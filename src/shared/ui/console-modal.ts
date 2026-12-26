/**
 * 「用量与控制台」独立弹窗（4-Tab，深色毛玻璃风格）。
 *
 * 设计要点：
 * 1. 纯原生 DOM + 纯原生 <svg> 面积折线图 —— 零第三方图表库、零 node:* 导入；
 * 2. 零 window.confirm / window.alert：危险操作一律「5 秒原地二次点击确认」；
 * 3. 零后台轮询：官方额度只在人类手动点击「刷新额度」时单次请求，
 *    用量看板只在打开弹窗 / 切换 Tab / 切换周期时单次请求，
 *    诊断日志只在切到该 Tab / 点击「刷新」/ 清空后单次请求；
 * 4. 用户可见文案零方位词；
 * 5. 所有动态文本一律走 textContent，绝不用 innerHTML 拼接日志 / 错误文本。
 *
 * 这里导出的纯格式化函数全部无副作用，便于单测直调。
 */
import type { AcpVersionStatus } from '../protocol.js';
import type {
  RemoteNodeUpdateCheckResponse,
  RemoteNodeUpdateResponse,
  SystemUpdateStatusResponse,
} from '../remote-node-protocol.js';
import type { ConsoleModalClient } from './acp-types.js';
export type { ConsoleModalClient } from './acp-types.js';
import { AGY_PLUGIN_VERSION } from '../version.js';
import {
  ACP_AUTO_REFRESH_CONTEXT_MAX_TOKENS,
  ACP_AUTO_REFRESH_TURNS_MAX,
  ACP_AUTO_REFRESH_TURNS_MIN,
  ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS,
  ACP_KEEP_ALIVE_INTERVAL_MAX,
  ACP_KEEP_ALIVE_INTERVAL_MIN,
  ACP_KEEP_ALIVE_TEXT_MAX_LENGTH,
  clampAcpAutoRefreshContextTokens,
  clampAcpAutoRefreshTurns,
  clampAcpKeepAliveIntervalTurns,
  createDefaultAcpKeepAliveConfig,
  createEmptyAcpAuthStatus,
  normalizeAcpAutoRefreshConfig,
  normalizeAcpContextUsage,
  formatOfficialQuotaErrorText,
  formatQuotaCooldownHint,
  normalizeAcpKeepAliveConfig,
  normalizeAcpLogsClearResponse,
  normalizeAcpLogsResponse,
  normalizeAcpPromptLayersPayload,
  normalizeAcpSessionPolicy,
  resolveAuthStatusAuthenticated,
  isUsageChatRef,
} from './acp-normalizers.js';
import {
  type AcpAuthFlowState,
  type AcpAuthStatusResponse,
  type AcpAutoRefreshConfig,
  type AcpContextUsage,
  type AcpDiagnosticLogEntry,
  type AcpKeepAliveConfig,
  type AcpKeepAliveMode,
  type AcpKeepAliveNowRequest,
  type AcpKeepAliveNowResponse,
  type AcpLogsResponse,
  type AcpSessionPolicy,
  type AcpUsageDashboardResponse,
  type AcpUsageLedgerRecord,
  type AcpUsagePeriod,
  type AcpUsageRankItem,
  type AcpUsageSummary,
  type AcpUsageTrendBucket,
  type OfficialQuotaPool,
  type OfficialQuotaSnapshot,
  type OfficialQuotaWindow,
  type LanAccessAuthMode,
  type LanAccessStatusResponse,
  type LanAccessUpdateRequest,
  type LanAccessUpdateResponse,
  type RestartServiceResponse,
  type AcpNodeActivateResponse,
  type AcpConsoleCapabilities,
  type AcpNodeMutatePayload,
  type AcpNodesStateResponse,
  type AcpNodeTestPayload,
  type AcpNodeTestResponse,
  type AcpRemoteNodePublicItem,
  type AcpUsageScopeResponse,
  type BridgeReadiness,
} from './acp-types.js';
import {
  allowsRemoteWebLogin,
  classifyEndpointSecurity,
  decodeRemoteNodePairingUri,
  LOCAL_NODE_ID,
  REMOTE_NODE_PROTOCOL_VERSION,
  USAGE_NODE_SCOPE_ACTIVE,
  USAGE_NODE_SCOPE_ALL,
} from '../remote-node-protocol.js';
import {
  AGENTS_MD_MAX_BYTES,
  TAIL_INTERVAL_DEFAULT,
  TAIL_INTERVAL_MAX,
  TAIL_INTERVAL_MIN,
  applyRawEdits,
  compileAgentsWithToolCatalog,
  compileHeadItems,
  compileToolPromptCatalog,
  createEmptyPromptLayersConfig,
  detectRawUnrecognized,
  discardRawPassthrough,
  formatTailAnchorLine,
  getEffectiveCompiled,
  getEnabledToolPrompts,
  measureToolPromptText,
  normalizeToolPromptItems,
  resolveToolPromptMode,
  resolveToolPromptReadPolicy,
  sanitizeToolPromptId,
  utf8ByteLength,
  validatePromptLayersConfig,
} from '../prompt-layers.js';
import type {
  AcpPromptLayersApiPayload,
  AcpPromptLayersChatScopeOption,
  AcpPromptLayersConfig,
  PromptLayersCompiledSections,
  PromptLayerItem,
  PromptLayerSection,
  PromptLayersScope,
  TailPromptRef,
  TailRefSource,
  TailTriggerMode,
  ToolPromptExposureMode,
  ToolPromptReadPolicy,
  ToolPromptItem,
  ToolPromptSourceKind,
} from '../prompt-layers.js';
import {
  parsePresetJsonEntries,
  readActivePresetEntries,
  type PresetCandidateEntry,
} from './preset-reader.js';
import { ACP_MODE_NOTICE_TEXT, ENGINE_MODE_CONFIRM_NOTICE_TEXT } from './acp-constants.js';
import { createNodeNoteField } from './remote-node-note.js';
import { beginCopyText } from './clipboard.js';

/* ------------------------------------------------------------------ *
 * 节点 ID 与文案常量（全部零方位词）
 * ------------------------------------------------------------------ */

/** 弹窗遮罩层根节点 ID。 */
export const CONSOLE_MODAL_BACKDROP_ID = 'agy-console-modal-backdrop';
/** 弹窗内容面板 ID。 */
export const CONSOLE_MODAL_ID = 'agy-console-modal';
/** 外部状态栏「控制台」开关按钮 ID（ACP 分支与安全模式共用同一枚按钮）。 */
export const CONSOLE_TOGGLE_BUTTON_ID = 'agy-console-toggle-btn';
/** 外部状态栏「控制台」按钮文案。 */
export const CONSOLE_TOGGLE_BUTTON_TEXT = '控制台';
/** 外部状态栏「控制台」按钮 tooltip。 */
export const CONSOLE_TOGGLE_BUTTON_TOOLTIP =
  '打开「用量与控制台」（用量统计 / 调用明细 / 控制中心 / 提示词编排 / 诊断日志）';
/** 外部状态栏上下文百分比胶囊 ID。 */
export const ACP_CONTEXT_BADGE_ID = 'agy-acp-context-badge';

/** 弹窗标题。 */
export const CONSOLE_MODAL_TITLE = '用量与控制台';
/** 弹窗关闭按钮文案。 */
export const CONSOLE_CLOSE_BUTTON_TEXT = '×';
/** 关闭按钮 tooltip。 */
export const CONSOLE_CLOSE_BUTTON_TOOLTIP = '关闭「用量与控制台」';

/** 5 个 Tab 的标识（第 5 个「提示词编排」排在控制中心与诊断日志之间）。 */
export type ConsoleTab = 'usage' | 'details' | 'control' | 'prompts' | 'logs';

/** 持久化上次激活 Tab 的 localStorage 键名。 */
export const CONSOLE_LAST_TAB_STORAGE_KEY = 'agy:console-last-tab';

/** 持久化用量统计节点筛选范围的 localStorage 键名。 */
export const CONSOLE_USAGE_NODE_SCOPE_STORAGE_KEY = 'agy:console-usage-node-scope';

export const CONSOLE_NODES_OPEN_TEXT = '高级设置';
export const CONSOLE_NODES_TITLE = '高级设置';
export const CONSOLE_NODES_BACK_TEXT = '← 返回';
export const CONSOLE_NODES_ADD_TEXT = '+ 添加远端节点';
export const CONSOLE_NODES_REMOTE_LOGIN_TEXT = '远端终端登录';
export const CONSOLE_NODES_REMOTE_LOGIN_HINT =
  '公网明文 HTTP 不允许网页登录，请改用内置 HTTPS 自签证书、VPN 或 SSH 隧道。';
export const CONSOLE_NODES_EMPTY_GUIDANCE =
  '尚未配置运行节点：这台设备可仅运行酒馆与控制台，请粘贴远端节点生成的 agy-node://v1/... 配对串。';
export const CONSOLE_NODES_SELECT_GUIDANCE =
  '已保存远端节点，但当前尚未启用运行节点。请前往节点列表手动选择并启用。';
export const CONSOLE_NODES_SELECT_CTA_TEXT = '选择运行节点';
export const CONSOLE_NODES_REMOTE_UNREACHABLE_TEXT =
  '当前远端节点暂不可达，请检查节点服务与网络连接。';
export const CONSOLE_NODES_SAVE_ONLY_TEXT = '仅保存';
export const CONSOLE_NODES_SAVE_AND_ACTIVATE_TEXT = '保存并启用';
export const CONSOLE_NODES_SAVED_ACTIVATE_BUSY_TEXT =
  '节点已保存，当前未启用。请在本轮生成结束后手动启用。';
export const CONSOLE_NODES_SAVED_ACTIVATE_FAILED_TEXT =
  '节点已保存，但未能立即启用，请在节点列表手动启用。';
export const CONSOLE_READINESS_DEGRADED_TITLE = '服务端运行环境受限';
export const CONSOLE_MULTI_USER_UNSUPPORTED_TEXT =
  '当前暂不支持酒馆多用户模式（multi_user_unsupported），请切回单用户配置后重试。';
export const CONSOLE_NODES_SWITCH_BUSY_TEXT =
  '当前有对话正在生成，请等待完成后再切换节点';
export const CONSOLE_NODES_FOOTER_NOTE =
  '手动切换节点后，各对话下一轮会在目标节点自动重建上下文（首轮前缀缓存会重算一次），原节点会话记录保持隔离。';
export const CONSOLE_NODES_PUBLIC_HTTP_CONFIRM_TEXT = '我知晓明文公网传输风险';
export const CONSOLE_NODES_DELETE_ARMED_TEXT = '确认删除？';
export const CONSOLE_NODES_EXPORT_PAIRING_TEXT = '导出配对串';
export const CONSOLE_NODES_EXPORT_PAIRING_ARMED_TEXT = '确认导出';
export const CONSOLE_NODES_EXPORT_PAIRING_BUSY_TEXT = '导出中…';
export const CONSOLE_NODES_EXPORT_PAIRING_COPIED_TEXT =
  '已复制配对串（含节点密钥，请勿转发给他人）';
export const CONSOLE_NODES_EXPORT_PAIRING_FALLBACK_HINT =
  '当前浏览器限制自动复制，请手动复制配对串（含节点密钥，请勿转发给他人）';
export const CONSOLE_NODES_EXPORT_PAIRING_HIDE_TEXT = '隐藏';
export const CONSOLE_NODES_EXPORT_PAIRING_FAILED_TEXT = '导出配对串失败，请稍后重试。';

/** 首次无记忆时「控制台」开关默认落点的 Tab。 */
const DEFAULT_CONSOLE_TAB: ConsoleTab = 'control';

/** Tab 文案表（顺序即导航栏渲染顺序）。 */
export const CONSOLE_TAB_LABELS = {
  usage: '用量统计',
  details: '调用明细',
  control: '控制中心',
  prompts: '提示词编排',
  logs: '诊断日志',
} as const;

/** 周期切换胶囊文案。 */
export const CONSOLE_PERIOD_LABELS = {
  today: '今天',
  '7d': '7天',
  '30d': '30天',
  all: '全部',
} as const;

/** 排行维度文案。 */
export const CONSOLE_RANK_KIND_LABELS = {
  model: '模型排行',
  chat: '会话排行',
} as const;

/** 排行排序维度文案（零费用排序）。 */
export const CONSOLE_RANK_SORT_LABELS = {
  tokens: 'Token',
  speed: '均速',
  calls: '调用次数',
} as const;

/** 排行维度与排序维度类型。 */
export type ConsoleRankKind = keyof typeof CONSOLE_RANK_KIND_LABELS;
export type ConsoleRankSort = keyof typeof CONSOLE_RANK_SORT_LABELS;

/** 官方额度卡片标题。 */
export const CONSOLE_QUOTA_TITLE = '官方剩余额度';
/** 官方额度刷新按钮文案（仅为外部兼容导出，刷新入口已迁至状态栏双环胶囊）。 */
export const CONSOLE_QUOTA_REFRESH_TEXT = '刷新额度';
/** 官方额度未获取时的精简占位文案。 */
export const CONSOLE_QUOTA_EMPTY_HINT = '';
/** 官方额度获取中提示。 */
export const CONSOLE_QUOTA_LOADING_TEXT = '正在获取官方剩余额度…';
/** 「刷新额度」按钮的获取中文案。 */
export const CONSOLE_QUOTA_BUSY_TEXT = '获取中…';
/**
 * 额度刷新冷却倒计时默认文案（完整 30 秒窗口），实际渲染按真实剩余秒数实时递减。
 */
export const CONSOLE_QUOTA_COOLDOWN_HINT_TEXT = '30秒后可再次查询';
/** 账号刷新短提示的自动隐藏时长（毫秒）。 */
export const CONSOLE_COOLDOWN_HINT_MS = 2800;
/**
 * 官方额度刷新的本地冷却兜底窗口（秒）。
 *
 * 服务端未下发剩余秒数时按此起步，既保证冷却期内点击绝不发请求，
 * 也在控制台标题旁实时展示剩余倒计时并在归零后自动隐藏。
 */
export const CONSOLE_QUOTA_REFRESH_COOLDOWN_SEC = 30;
/** 额度窗口缺失时的占位文案。 */
export const CONSOLE_QUOTA_NO_DATA_TEXT = '-';
/** 未消耗时的占位文案（绝不显示 1970 年）。 */
export const CONSOLE_QUOTA_UNUSED_TEXT = '未消耗 / 满额';
/** 已到达重置时间的文案。 */
export const CONSOLE_QUOTA_REACHED_TEXT = '已到达重置时间';

/** 「重启服务」按钮文案。 */
export const CONSOLE_RESTART_TEXT = '重启服务';
/** 「重启服务」第 1 击后的原地确认文案前缀（后缀为剩余秒数）。 */
export const CONSOLE_RESTART_ARMED_TEXT = '确认重启？';
/** 运行环境不支持重启时的禁用原因文案。 */
export const CONSOLE_RESTART_UNSUPPORTED_TEXT =
  '当前运行环境不支持在此重启服务';
/** 重启进行中的提示文案。 */
export const CONSOLE_RESTART_BUSY_TEXT = '正在重启服务…';
/** 重启完成后（SSE 重连收到新 HELLO）的恢复提示。 */
export const CONSOLE_RESTART_READY_TEXT = '服务已重启，已恢复连接。';

/** 「清空本地统计」按钮文案。 */
export const CONSOLE_CLEAR_USAGE_TEXT = '清空本地统计';
/** 「清空本地统计」第 1 击后的原地确认文案前缀。 */
export const CONSOLE_CLEAR_USAGE_ARMED_TEXT = '确认清空？';

/** 5 秒原地二次点击确认窗口（毫秒）。 */
export const CONSOLE_CONFIRM_WINDOW_MS = 5_000;

/** ACP 模式下切换回安全模式的按钮文案。 */
export const CONSOLE_SWITCH_SAFE_TEXT = '切换安全模式';
/** 安全模式下切换至 ACP 模式的按钮文案。 */
export const CONSOLE_SWITCH_ACP_TEXT = '切换 ACP 模式';
/** 安全模式切换风险确认条的确认按钮文案。 */
export const CONSOLE_SWITCH_ACP_CONFIRM_TEXT = '确认切换 ACP';
/** 安全模式切换风险确认条的取消按钮文案。 */
export const CONSOLE_SWITCH_CANCEL_TEXT = '取消';

/** 引擎模式被环境变量锁定时的提示（零方位词）。 */
export const CONSOLE_ENV_LOCKED_TEXT =
  '当前模式已由环境变量锁定，暂不支持在界面切换';

/** 趋势图空数据占位文案。 */
export const CONSOLE_TREND_EMPTY_TEXT =
  '还没有可展示的用量趋势，开始聊天后自动统计';

/** 明细表空数据占位文案。 */
export const CONSOLE_DETAILS_EMPTY_TEXT =
  '还没有调用明细，发起一次对话后自动记录';
/** 明细表首次读取中的提示文案。 */
export const CONSOLE_DETAILS_LOADING_TEXT = '正在读取调用明细…';

/** 明细行可点击查看提示词的 tooltip（零方位词）。 */
export const CONSOLE_DETAILS_INSPECT_TOOLTIP = '点击查看本轮提示词原文';

/** 「调用明细」对话筛选下拉的首项文案（空串值 = 全部对话）。 */
export const CONSOLE_DETAILS_FILTER_ALL_LABEL = '全部对话';
/** 「调用明细」按酒馆对话筛选的游戏内标签。 */
export const CONSOLE_DETAILS_FILTER_LABEL = '对话';
/** 「调用明细」按酒馆对话筛选的无障碍名称。 */
export const CONSOLE_DETAILS_FILTER_ARIA = '按酒馆对话筛选';
/** 「调用明细」筛选后零结果的温和空提示。 */
export const CONSOLE_DETAILS_FILTER_EMPTY_TEXT =
  '当前筛选下没有调用明细，切换为「全部对话」即可查看全部记录';

/** 边缘收起标签节点 ID。 */
export const CONSOLE_MODAL_DOCK_ID = 'agy-console-modal-dock';
/** 标题栏收边按钮 tooltip（绝不出现「收边」二字之外的方位词）。 */
export const CONSOLE_DOCK_TOOLTIP = '收起到浏览器边缘';
/** 边缘收起标签展开 tooltip。 */
export const CONSOLE_UNDOCK_TOOLTIP = '展开「用量与控制台」';
/** 边缘收起标签展示短标题。 */
export const CONSOLE_DOCK_TAB_LABEL = '控制台';

/** 弹窗最小宽度（像素）。 */
export const CONSOLE_MODAL_MIN_WIDTH = 520;
/** 弹窗最小高度（像素）。 */
export const CONSOLE_MODAL_MIN_HEIGHT = 420;
/** 弹窗默认宽度（像素，7 列明细完整铺开）。 */
export const CONSOLE_MODAL_DEFAULT_WIDTH = 760;
/** 弹窗默认高度（像素）。 */
export const CONSOLE_MODAL_DEFAULT_HEIGHT = 680;
/** 视口边缘保留的安全留白（像素）。 */
export const CONSOLE_VIEWPORT_GUTTER = 16;

/** 控制中心「兼容 assistant 续写预填」开关卡片的开关节点 ID。 */
export const CONSOLE_PREFILL_COMPAT_TOGGLE_ID = 'agy-console-prefill-compat-toggle';
/** 控制中心「兼容 assistant 续写预填」开关标题。 */
export const CONSOLE_PREFILL_COMPAT_TITLE = '兼容 assistant 续写预填';
/** 控制中心「兼容 assistant 续写预填」开关说明。 */
export const CONSOLE_PREFILL_COMPAT_DESCRIPTION =
  '开启后自动剥离预设末尾的 assistant 预填楼层，避免增量引擎误判历史分叉（默认关闭）';
/** 开关保存中的提示文案。 */
export const CONSOLE_PREFILL_COMPAT_SAVING_TEXT = '正在保存…';
/** 开关保存失败后的提示文案。 */
export const CONSOLE_PREFILL_COMPAT_SAVE_FAILED_TEXT =
  '偏好保存失败，已恢复原状态，请稍后重试';

/* ------------------------------------------------------------------ *
 * Batch 2：「会话保鲜策略 / 长对话预设保活」文案与动作常量
 *（全部零方位词、零原生确认框、零预填规则）
 * ------------------------------------------------------------------ */

/** 会话保鲜策略卡片标题。 */
export const CONSOLE_SESSION_POLICY_CARD_TITLE = '会话保鲜策略';
/** 会话保鲜策略三档的展示文案（顺序即渲染顺序）。 */
export const CONSOLE_SESSION_POLICY_LABELS: ReadonlyArray<{
  value: AcpSessionPolicy;
  label: string;
}> = Object.freeze([
  { value: 'sticky', label: '常规增量（推荐）' },
  { value: 'auto_refresh', label: '定期自动换新' },
  { value: 'stateless', label: '每轮无状态（实验）' },
]);
/** 三档各自的简明说明（切换后随档位更新，全部大白话、零方位词、零黑话）。 */
export const CONSOLE_SESSION_POLICY_DESCRIPTIONS: Readonly<
  Record<AcpSessionPolicy, string>
> = Object.freeze({
  sticky:
    '同一个聊天一直续写，最省额度、响应最快。如果你大改或删掉了较早的楼层，只会温和提醒你手动点「换新会话」，不会擅自重开。',
  auto_refresh:
    '平时照常有状态增量续写，保住高缓存命中率；当对话达到设定轮数或上下文占用阈值时，下一轮发消息前自动重开干净会话并全量同步。',
  stateless:
    '每发一条消息都重开新会话并把全部历史重新发一遍，彻底避免记忆错乱，但无法复用缓存，额度消耗和等待时间会明显增加。',
});
/** 会话保鲜分段按钮的 data-agy-action。 */
export const CONSOLE_SESSION_POLICY_ACTION = 'set-session-policy';
/** 「每轮无状态（实验）」的 5 秒原地二次确认警示文案。 */
export const CONSOLE_STATELESS_CONFIRM_TEXT =
  '开启后每条消息都会重开新会话并重发全部历史，会显著增加额度消耗和等待时间，高频新建会话也有风控风险。5 秒内再点一次确认开启';
/** 二次确认窗口（毫秒，与既有原位二次点击确认一致）。 */
export const CONSOLE_STATELESS_CONFIRM_WINDOW_MS = 5_000;
/** 会话保鲜策略保存失败提示。 */
export const CONSOLE_SESSION_POLICY_SAVE_FAILED_TEXT =
  '会话保鲜策略保存失败，已恢复原状态，请稍后重试';
/** 会话保鲜策略保存中提示。 */
export const CONSOLE_SESSION_POLICY_SAVING_TEXT = '正在保存…';

/** 独立「大改自动洗白」开关的 DOM id 与文案常量（零方位词）。 */
export const CONSOLE_AUTO_CLEAN_TOGGLE_ID = 'agy-console-auto-clean-toggle';
export const CONSOLE_AUTO_CLEAN_TITLE = '大改自动洗白';
export const CONSOLE_AUTO_CLEAN_DESCRIPTION =
  '平时照常续写；一旦你大改角色卡、预设或删改较早楼层，下一轮发消息前会自动重开干净会话，省去手动点换新。';
export const CONSOLE_AUTO_CLEAN_STATELESS_DESC =
  '当前处于「每轮无状态（实验）」，每一轮都会自动重开会话，此开关已自动停用。';
export const CONSOLE_AUTO_CLEAN_SAVE_FAILED_TEXT =
  '大改自动洗白开关保存失败，已恢复原状态，请稍后重试';

/** 定期自动换新设置面板的动作、DOM id 与文案常量（零方位词）。 */
export const CONSOLE_AUTO_REFRESH_SAVE_ACTION = 'save-auto-refresh';
export const CONSOLE_AUTO_REFRESH_BY_TURNS_ID = 'agy-console-auto-refresh-by-turns';
export const CONSOLE_AUTO_REFRESH_MAX_TURNS_ID = 'agy-console-auto-refresh-max-turns';
export const CONSOLE_AUTO_REFRESH_BY_CONTEXT_ID = 'agy-console-auto-refresh-by-context';
export const CONSOLE_AUTO_REFRESH_MAX_CONTEXT_K_ID = 'agy-console-auto-refresh-max-context-k';
export const CONSOLE_AUTO_REFRESH_SAVE_LABEL = '保存设置';
export const CONSOLE_AUTO_REFRESH_SAVING_LABEL = '正在保存…';
export const CONSOLE_AUTO_REFRESH_SAVED_TEXT = '定期自动换新设置已保存';
export const CONSOLE_AUTO_REFRESH_SAVE_FAILED_TEXT = '定期自动换新设置保存失败，请稍后重试';
export const CONSOLE_AUTO_REFRESH_BOTH_OFF_ERROR = '请至少启用一项自动换新条件';
export const CONSOLE_AUTO_REFRESH_TURNS_RANGE_ERROR = '对话轮数需在 2 到 200 之间';
export const CONSOLE_AUTO_REFRESH_CONTEXT_MIN_ERROR = '上下文阈值不能低于 10K';
export const CONSOLE_AUTO_REFRESH_CONTEXT_512K_WARNING =
  '提示：超过 512K 后可能先触发上游上下文压缩';

/** 定期自动换新草稿输入结构。 */
export interface AutoRefreshDraftInput {
  byTurns: boolean;
  maxTurnsInput: string | number;
  byContext: boolean;
  maxContextKInput: string | number;
}

/** 定期自动换新草稿校验结果。 */
export interface AutoRefreshValidationResult {
  valid: boolean;
  error: string;
  warning: string;
  config?: AcpAutoRefreshConfig;
}

/**
 * 解析当前模型的上下文窗口上限（Token）。
 *
 * 优先级：实测 `contextUsage.size` > Claude 200K > Gemini 1M > 默认 1M。
 */
export function resolveModelContextLimitTokens(
  contextUsage?: AcpContextUsage | null,
  selectedModel?: string,
): number {
  if (contextUsage && Number.isFinite(contextUsage.size) && contextUsage.size > 0) {
    return Math.trunc(contextUsage.size);
  }
  const model = String(selectedModel ?? '');
  if (/claude/i.test(model)) return 200_000;
  if (/gemini/i.test(model)) return 1_000_000;
  return 1_000_000;
}

/**
 * 纯函数：校验「定期自动换新」草稿输入。
 *
 * - 两项均未勾选 → 硬拦截；
 * - 勾选轮数时须为 `2..200` 的整数；
 * - 勾选上下文时须为 `>= 10K` 且 `< 当前模型上下文上限`（同时 `<= 1000K`）；
 * - 1M 模型下超过 `512K` 且未达上限时给出温和非阻塞提示。
 */
export function validateAutoRefreshDraft(
  draft: AutoRefreshDraftInput,
  modelLimitTokens: number,
): AutoRefreshValidationResult {
  const byTurns = draft.byTurns === true;
  const byContext = draft.byContext === true;
  if (!byTurns && !byContext) {
    return { valid: false, error: CONSOLE_AUTO_REFRESH_BOTH_OFF_ERROR, warning: '' };
  }

  let resolvedTurns = clampAcpAutoRefreshTurns(draft.maxTurnsInput);
  if (byTurns) {
    const rawTurnsStr = String(draft.maxTurnsInput ?? '').trim();
    const parsedTurns = Number(rawTurnsStr);
    if (
      !rawTurnsStr ||
      !Number.isFinite(parsedTurns) ||
      !Number.isInteger(parsedTurns) ||
      parsedTurns < ACP_AUTO_REFRESH_TURNS_MIN ||
      parsedTurns > ACP_AUTO_REFRESH_TURNS_MAX
    ) {
      return { valid: false, error: CONSOLE_AUTO_REFRESH_TURNS_RANGE_ERROR, warning: '' };
    }
    resolvedTurns = parsedTurns;
  }

  let resolvedTokens = clampAcpAutoRefreshContextTokens(
    Math.round(Number(draft.maxContextKInput) * 1000),
  );
  let warning = '';
  if (byContext) {
    const rawKStr = String(draft.maxContextKInput ?? '').trim();
    const parsedK = Number(rawKStr);
    if (!rawKStr || !Number.isFinite(parsedK) || parsedK < 10) {
      return { valid: false, error: CONSOLE_AUTO_REFRESH_CONTEXT_MIN_ERROR, warning: '' };
    }
    const tokens = Math.round(parsedK * 1000);
    const effectiveLimit =
      Number.isFinite(modelLimitTokens) && modelLimitTokens > 0
        ? Math.trunc(modelLimitTokens)
        : 1_000_000;
    if (tokens >= effectiveLimit) {
      return {
        valid: false,
        error:
          '上下文阈值不能大于或等于当前模型上限（约 ' +
          String(Math.floor(effectiveLimit / 1000)) +
          'K）',
        warning: '',
      };
    }
    if (tokens > ACP_AUTO_REFRESH_CONTEXT_MAX_TOKENS) {
      return { valid: false, error: '上下文阈值不能超过 1000K', warning: '' };
    }
    resolvedTokens = tokens;
    if (effectiveLimit >= 1_000_000 && parsedK > 512 && tokens < effectiveLimit) {
      warning = CONSOLE_AUTO_REFRESH_CONTEXT_512K_WARNING;
    }
  }

  return {
    valid: true,
    error: '',
    warning,
    config: {
      byTurns,
      maxTurns: resolvedTurns,
      byContext,
      maxContextTokens: resolvedTokens,
    },
  };
}

/** 长对话预设保活卡片标题。 */
export const CONSOLE_KEEP_ALIVE_CARD_TITLE = '长对话预设保活';
/** 保活三档的展示文案（顺序即渲染顺序）。 */
export const CONSOLE_KEEP_ALIVE_MODE_LABELS: ReadonlyArray<{
  value: AcpKeepAliveMode;
  label: string;
}> = Object.freeze([
  { value: 'off', label: '关闭' },
  { value: 'custom', label: '自定义保活' },
  { value: 'full_preset', label: '完整预设保活' },
]);
/** 保活分段按钮的 data-agy-action。 */
export const CONSOLE_KEEP_ALIVE_MODE_ACTION = 'set-keepalive-mode';
/** 保存按钮的 data-agy-action。 */
export const CONSOLE_KEEP_ALIVE_SAVE_ACTION = 'save-keepalive';
/** 间隔设置行的前缀 / 后缀文案。 */
export const CONSOLE_KEEP_ALIVE_INTERVAL_PREFIX = '每隔';
export const CONSOLE_KEEP_ALIVE_INTERVAL_SUFFIX = '轮增量刷新';
/** 间隔输入框的 aria-label。 */
export const CONSOLE_KEEP_ALIVE_INTERVAL_LABEL = '每隔多少轮刷新一次';
/** 间隔输入框的类名。 */
export const CONSOLE_KEEP_ALIVE_INTERVAL_CLASS = 'agy-console-keepalive-interval';
/** 自定义保活多行文本框的占位文案（绝不预填任何默认规则）。 */
export const CONSOLE_KEEP_ALIVE_TEXTAREA_PLACEHOLDER =
  '粘贴你希望每隔几轮重申的字数、文风、人称或格式要点（留空不会触发，仅存本机不写入日志）';
/** 自定义保活多行文本框的类名。 */
export const CONSOLE_KEEP_ALIVE_TEXTAREA_CLASS = 'agy-console-keepalive-textarea';
/** 保活自定义文本的上限（与服务端逐字对齐）。 */
export const CONSOLE_KEEP_ALIVE_TEXT_MAX_LENGTH = ACP_KEEP_ALIVE_TEXT_MAX_LENGTH;
/** `custom` 档切入时的建议间隔（轮）。 */
export const CONSOLE_KEEP_ALIVE_CUSTOM_SUGGEST_INTERVAL = 5;
/** `full_preset` 档切入时的建议间隔（轮）。 */
export const CONSOLE_KEEP_ALIVE_FULL_PRESET_SUGGEST_INTERVAL = 10;
/** 完整预设保活的说明文案。 */
export const CONSOLE_KEEP_ALIVE_FULL_PRESET_DESCRIPTION =
  '每隔设定轮数自动刷新酒馆原生静态预设与角色卡（自动排除历史对话与动态召回）';
/** 保存按钮文案。 */
export const CONSOLE_KEEP_ALIVE_SAVE_TEXT = '保存保活设置';
/** 保存成功轻反馈文案。 */
export const CONSOLE_KEEP_ALIVE_SAVED_TEXT = '已保存';
/** 保存失败提示文案。 */
export const CONSOLE_KEEP_ALIVE_SAVE_FAILED_TEXT = '保活设置保存失败，请稍后重试';
/** 保存中提示文案。 */
export const CONSOLE_KEEP_ALIVE_SAVING_TEXT = '正在保存…';
/** 自定义保活留空时的温和提示（绝不会触发任何内容）。 */
export const CONSOLE_KEEP_ALIVE_EMPTY_TEXT_HINT =
  '留空不会触发保活，切回「关闭」可彻底停用';

/* ------------------------------------------------------------------ *
 * ⚡ 立刻保活（一次性下轮保活）文案常量
 * ------------------------------------------------------------------ */

/** 「⚡ 立刻保活」按钮的 data-agy-action（便于单测与事件定位）。 */
export const CONSOLE_KEEP_ALIVE_NOW_ACTION = 'keepalive-now';
/** 「⚡ 立刻保活」按钮的 DOM id。 */
export const CONSOLE_KEEP_ALIVE_NOW_ID = 'agy-console-keepalive-now';
/** 「⚡ 立刻保活」按钮的类名（普通态 / 已预约高亮态共用）。 */
export const CONSOLE_KEEP_ALIVE_NOW_CLASS = 'agy-console-keepalive-now';
/** 普通态按钮文案。 */
export const CONSOLE_KEEP_ALIVE_NOW_TEXT = '⚡ 立刻保活';
/** 请求进行中的禁用态文案（防重入）。 */
export const CONSOLE_KEEP_ALIVE_NOW_BUSY_TEXT = '处理中…';
/** 已预约态按钮文案（再次点击即取消预约）。 */
export const CONSOLE_KEEP_ALIVE_NOW_PENDING_TEXT = '✓ 已预约下轮立刻保活（点击取消）';
/** 已预约高亮态类名。 */
export const CONSOLE_KEEP_ALIVE_NOW_PENDING_CLASS = 'is-pending';
/** 已预约高亮态别名类名（与 `is-pending` 同时挂载，便于主题覆盖）。 */
export const CONSOLE_KEEP_ALIVE_NOW_ARMED_CLASS = 'is-armed';

/** `off` 档下的一次性完整预设救援说明（绝不影响定期关闭配置）。 */
export const CONSOLE_KEEP_ALIVE_NOW_OFF_DESCRIPTION =
  '当前未开定期保活，点击将在下一轮执行一次完整预设保活（不改动定期关闭配置）';
/** `custom` / `full_preset` 档下的简洁说明。 */
export const CONSOLE_KEEP_ALIVE_NOW_ACTIVE_DESCRIPTION =
  '点击后下一轮对话立刻执行一次保活，成功后重置间隔计数';

/** 自定义保活文本为空时的阻断提示（绝不发网络请求）。 */
export const CONSOLE_KEEP_ALIVE_NOW_EMPTY_CUSTOM_TEXT =
  '请先填写自定义保活内容后再点立刻保活';
/** 已预约「下一轮立刻保活」的成功提示。 */
export const CONSOLE_KEEP_ALIVE_NOW_PENDING_NOTICE = '已预约下轮立刻保活，下一轮对话会立刻执行一次';
/** 取消预约成功提示。 */
export const CONSOLE_KEEP_ALIVE_NOW_CANCELLED_NOTICE = '已取消下轮立刻保活预约';
/** 预约失败提示（服务端无中文原因时的兜底）。 */
export const CONSOLE_KEEP_ALIVE_NOW_FAILED_TEXT = '立刻保活预约失败，请稍后重试';
/** 取消预约失败提示（服务端无中文原因时的兜底）。 */
export const CONSOLE_KEEP_ALIVE_NOW_CANCEL_FAILED_TEXT = '取消预约失败，请稍后重试';
/** 草稿自动保存失败提示（保存失败必须中止预约）。 */
export const CONSOLE_KEEP_ALIVE_NOW_SAVE_FAILED_TEXT =
  '保活草稿自动保存失败，已中止本次预约';

/**
 * 按当前保活档位挑选「立刻保活」的说明文案（纯函数，便于单测直调）。
 *
 * - `off`：明确说明这是**一次性**完整预设救援，定期关闭配置绝不被改动；
 * - `custom` / `full_preset`：说明下一轮立刻保活并重置间隔计数。
 */
export function formatKeepAliveNowDescription(mode: AcpKeepAliveMode): string {
  return mode === 'off'
    ? CONSOLE_KEEP_ALIVE_NOW_OFF_DESCRIPTION
    : CONSOLE_KEEP_ALIVE_NOW_ACTIVE_DESCRIPTION;
}

/**
 * 从服务端回执里挑出可读的失败原因（只透传中文文案，其余一律回落兜底）。
 *
 * 红线：绝不把英文错误码 / 堆栈直接怼到用户面前。
 */
export function pickKeepAliveNowErrorText(
  response: AcpKeepAliveNowResponse | null | undefined,
  fallback: string,
): string {
  const candidates = [response?.message, response?.error];
  for (const candidate of candidates) {
    const text = String(candidate ?? '').trim();
    if (text && /[一-龥]/.test(text)) return text;
  }
  return fallback;
}

/* ------------------------------------------------------------------ *
 * 第 5 页签「提示词编排」文案、动作与交互常量
 *（用户可见文案全部零方位词、零原生确认框、零技术黑话）
 * ------------------------------------------------------------------ */

/** 提示词编排 Tab 根节点 ID。 */
export const CONSOLE_PROMPTS_ROOT_ID = 'agy-console-prompt-layers';
/** 提示词编排弹窗遮罩层 ID（添加 / 编辑条目 + Raw 未保存确认共用）。 */
export const CONSOLE_PROMPTS_OVERLAY_ID = 'agy-console-prompt-overlay';
/** 「ⓘ」气泡根节点 ID（三区共用同一枚气泡）。 */
export const CONSOLE_PROMPTS_INFO_POPOVER_ID = 'agy-console-prompt-info-popover';
/** 添加 / 编辑弹窗两个输入框的固定 ID（重绘后聚焦用）。 */
export const CONSOLE_PROMPTS_DIALOG_NAME_ID = 'agy-console-prompt-dialog-name';
export const CONSOLE_PROMPTS_DIALOG_CONTENT_ID = 'agy-console-prompt-dialog-content';

/** 二级视图文案（顺序即渲染顺序）。 */
export const CONSOLE_PROMPTS_VIEW_LABELS = {
  blocks: '提示词编辑器',
  raw: 'Raw',
} as const;

/** 二级视图标识。 */
export type ConsolePromptsView = keyof typeof CONSOLE_PROMPTS_VIEW_LABELS;

/** 三区标题。 */
export const CONSOLE_PROMPTS_SECTION_TITLES: Readonly<
  Record<PromptLayerSection, string>
> = Object.freeze({
  agents: 'AGENTS.md',
  systemPrompt: 'systemPrompt',
  tail: '尾部提醒',
});

/** 三区徽章文案。 */
export const CONSOLE_PROMPTS_SECTION_BADGES: Readonly<
  Record<PromptLayerSection, string>
> = Object.freeze({
  agents: '最高优先级',
  systemPrompt: '系统层',
  tail: '回复前敲黑板',
});

/** 提示词编排「ⓘ」说明气泡支持的分区键（含第 4 区按需工具提示词）。 */
export type PromptInfoKey = PromptLayerSection | 'toolPrompts';

/** 所有带「ⓘ」说明按钮的分区键列表。 */
const PROMPT_INFO_KEYS: readonly PromptInfoKey[] = Object.freeze([
  'agents',
  'systemPrompt',
  'tail',
  'toolPrompts',
]);

/** 四区说明文案（通俗玩家大白话、讲清用途 / 生效时机 / 缓存影响）。 */
export const CONSOLE_PROMPTS_INFO_DOCS: Readonly<
  Record<PromptInfoKey, readonly string[]>
> = Object.freeze({
  agents: Object.freeze([
    '放最看重的核心铁律和绝对禁忌（如人称、雷点、别提没选的选项），每轮都在最前面生效，上限约 24 KB，留空不生效。',
    '注意：改完下一轮立刻生效，但会打断当前对话的缓存（下一轮会重算一次额度）。建议放定型规则、改完再开聊，长对话中途尽量一次性改完，别反复微调。',
  ]),
  systemPrompt: Object.freeze([
    '放较长的常驻写作总纲、文风要求或整体规范，适合装 AGENTS 里放不下的长规则，同样长期置顶、不占聊天历史。',
    '注意：修改后不会立刻影响当前对话（也不破缓存）；需点「换新会话生效」（等同状态栏的「换新会话」，不删酒馆聊天记录）或开新聊天才会生效，换新后下一轮会重算一次缓存。',
  ]),
  tail: Object.freeze([
    '在 AI 动笔回复前的最后一刻再提醒一次，用来防走神、拉回节奏或纠正格式；点头部规则的「↗ 引用」可一键挂到这里。',
    '因为挂在对话最末尾，随时修改或开关都不会破坏前面长历史的缓存，最适合对话中途临时加规则或纠偏；建议设成「隔几轮」或需要时点「⚡ 下轮触发」。',
  ]),
  toolPrompts: Object.freeze([
    '主打静态大段规则、文风、设定与排版规范，平时不占上下文。默认「强制读取」（会话首次未读时先调 read_file 读完全文，已读不重读）；切为「按需读取」则仅在剧情相关时读取。',
    '三档递进模式（两项开关，遵从度与代价逐级递增）：',
    '1. 两项全关（默认 · 标准 .md）：AGENTS.md 目录引导读取独立 .md；单对话隔离、即改即生效，代价最低。',
    '2. 开启「SKILL.md 格式封装」：落盘为带标准 YAML 头的 SKILL.md，读后遵从度更高；仍支持单对话隔离与宏展开，零串台。',
    '3. 开启「注册为原生 Skill」：写入 .agents/skills/ 由宿主原生发现，触发率与遵从度最高，仅在 AGENTS.md 占固定极少授权字节（不列目录）；代价为全工作区共享，改动需换新会话生效。',
    '注意：请勿将每轮高频变动的实时状态变量放进大条目，以免反复重读增加上下文负担；已从预设导入的条目请在酒馆原预设中自行关闭对应开关。',
  ]),
});

/**
 * 无边框「ⓘ」图标的静态矢量标记（14×14，viewBox 16×16）。
 *
 * 红线：静态固定图标才允许写进 innerHTML，绝不含任何动态数据。
 */
export const CONSOLE_PROMPTS_INFO_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
  'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="8" cy="8" r="6.25" /><path d="M8 7.25v3.5" />' +
  '<circle cx="8" cy="4.75" r="0.65" fill="currentColor" stroke="none" /></svg>';

/** 悬停自动弹出气泡的延迟（与原型逐毫秒一致）。 */
export const CONSOLE_PROMPTS_INFO_HOVER_OPEN_MS = 480;
/** 移出后收起气泡的延迟（与原型逐毫秒一致）。 */
export const CONSOLE_PROMPTS_INFO_HOVER_CLOSE_MS = 180;

/** 「+ 添加」按钮文案。 */
export const CONSOLE_PROMPTS_ADD_TEXT = '+ 添加';
/** 「↻ 换新会话生效」按钮文案（与状态栏「换新会话」名称统一）。 */
export const CONSOLE_PROMPTS_REFRESH_SESSION_TEXT = '↻ 换新会话生效';
/** 「⚡ 下轮触发」按钮文案。 */
export const CONSOLE_PROMPTS_TRIGGER_TEXT = '⚡ 下轮触发';
/** 「⚡ 下轮触发」请求进行中的禁用态文案。 */
export const CONSOLE_PROMPTS_TRIGGER_BUSY_TEXT = '预约中…';
/** 已预约下轮触发的按钮文案。 */
export const CONSOLE_PROMPTS_TRIGGER_PENDING_TEXT = '✓ 已预约下轮';
/** 已预约下轮触发的按钮悬停提示。 */
export const CONSOLE_PROMPTS_TRIGGER_CANCEL_TITLE = '再次点击可取消预约';
/** 已预约下轮触发的轻提示文案。 */
export const CONSOLE_PROMPTS_TRIGGER_PENDING_NOTICE = '已预约下轮触发';
/** 取消下轮触发的轻提示文案。 */
export const CONSOLE_PROMPTS_TRIGGER_CANCELLED_NOTICE = '已取消下轮触发';
/** 预约下轮触发失败文案。 */
export const CONSOLE_PROMPTS_TRIGGER_FAILED_TEXT = '预约下轮触发失败，请稍后重试';
/** 取消下轮触发失败文案。 */
export const CONSOLE_PROMPTS_TRIGGER_CANCEL_FAILED_TEXT = '取消预约失败，请稍后重试';
export const CONSOLE_PROMPTS_TRIGGER_EMPTY_TEXT =
  '当前尾部没有可发送的内容，请先添加条目、勾选引用或开启完整预设重灌后再预约';
export const CONSOLE_PROMPTS_PASSTHROUGH_CONFIRM_TITLE = '将清理本区未识别内容';
export const CONSOLE_PROMPTS_PASSTHROUGH_CONFIRM_CANCEL_TEXT = '取消';
export const CONSOLE_PROMPTS_PASSTHROUGH_CONFIRM_JUMP_TEXT = '去 Raw 检查';
export const CONSOLE_PROMPTS_PASSTHROUGH_CONFIRM_OK_TEXT = '确认并清理';

/** 尾部提醒「同时重灌酒馆完整预设」开关行标题。 */
export const CONSOLE_PROMPTS_FULL_PRESET_TITLE = '同时重灌酒馆完整预设';
/** 关闭态副文案：只发送这里编排的尾部提醒条目。 */
export const CONSOLE_PROMPTS_FULL_PRESET_OFF_TEXT =
  '关闭：仅发送这里编排的尾部提醒条目（更省额度）。';
/** 开启态副文案：每次触发顺带重发当前角色卡与完整预设。 */
export const CONSOLE_PROMPTS_FULL_PRESET_ON_TEXT =
  '已开启：每次触发尾部提醒时，顺带把酒馆当前角色卡与完整预设重发一遍，防长对话失忆。';

/** 尾部触发模式（顺序即渲染顺序）。 */
export const CONSOLE_PROMPTS_TAIL_MODE_LABELS: ReadonlyArray<{
  value: TailTriggerMode;
  label: string;
}> = Object.freeze([
  { value: 'off', label: '关闭' },
  { value: 'every', label: '每轮' },
  { value: 'interval', label: '隔 N 轮' },
  { value: 'manual', label: '仅手动' },
]);

/** 间隔输入框后缀与 aria-label。 */
export const CONSOLE_PROMPTS_INTERVAL_UNIT_TEXT = '轮';
export const CONSOLE_PROMPTS_INTERVAL_ARIA = '每隔多少轮提醒一次';

/** 一键引用按钮的两种文案。 */
export const CONSOLE_PROMPTS_REF_TEXT = '↗ 引用';
export const CONSOLE_PROMPTS_REF_ACTIVE_TEXT = '✓ 已引用';
/** 移除引用按钮的 tooltip。 */
export const CONSOLE_PROMPTS_REF_REMOVE_TITLE = '移除引用';
/** 引用样式切换按钮的两种文案。 */
export const CONSOLE_PROMPTS_REF_ANCHOR_TEXT = '锚点';
export const CONSOLE_PROMPTS_REF_FULL_TEXT = '全文';
/** 尾部两个子块的标题。 */
export const CONSOLE_PROMPTS_REF_BLOCK_TITLE = '头部引用';
export const CONSOLE_PROMPTS_OWN_BLOCK_TITLE = '独立条目';

/** 统一空态文案（极简，不追加任何括号解释）。 */
export const CONSOLE_PROMPTS_EMPTY_ITEMS_TEXT = '暂无条目';
export const CONSOLE_PROMPTS_EMPTY_CONTENT_TEXT = '暂无内容';
export const CONSOLE_PROMPTS_EMPTY_REFS_TEXT = '无引用';
/** 引用卡上「来源条目已停用」的标灰提示。 */
export const CONSOLE_PROMPTS_DISABLED_TEXT = '已停用';
/** 未命名条目的兜底展示文案。 */
export const CONSOLE_PROMPTS_UNTITLED_TEXT = '未命名';

/** 条目卡片上的操作文案。 */
export const CONSOLE_PROMPTS_EDIT_TEXT = '编辑';
export const CONSOLE_PROMPTS_DELETE_TEXT = '删';
export const CONSOLE_PROMPTS_MOVE_UP_TEXT = '↑';
export const CONSOLE_PROMPTS_MOVE_DOWN_TEXT = '↓';
/** 删除成功提示前缀。 */
export const CONSOLE_PROMPTS_DELETED_PREFIX = '已删除：';

/** Raw 视图三种状态文案。 */
export const CONSOLE_PROMPTS_RAW_STATUS_READONLY_TEXT = '实时预览';
export const CONSOLE_PROMPTS_RAW_STATUS_FREE_TEXT = '自由编辑';
export const CONSOLE_PROMPTS_RAW_STATUS_DIRTY_TEXT = '自由编辑 · 未保存';
/** Raw 自由编辑的两个入口文案。 */
export const CONSOLE_PROMPTS_RAW_ENTER_TEXT = '进入自由编辑';
export const CONSOLE_PROMPTS_RAW_EXIT_TEXT = '退出自由编辑';
/** 保存 Raw 按钮的两种文案。 */
export const CONSOLE_PROMPTS_RAW_SAVE_TEXT = '保存 Raw';
export const CONSOLE_PROMPTS_RAW_SAVE_BUSY_TEXT = '保存中…';
/** Raw 保存成功提示。 */
export const CONSOLE_PROMPTS_RAW_SAVED_TEXT = '已保存并同步到提示词编辑器';
/** 实时未识别徽章文案（与原型逐字一致）。 */
export const CONSOLE_PROMPTS_RAW_UNRECOGNIZED_TEXT =
  '存在编辑器无法识别的内容，将原样发给模型';
/** 「查看内置保护规则」按钮文案。 */
export const CONSOLE_PROMPTS_GUARD_TOGGLE_TEXT = '查看内置保护规则';
/** 服务端未下发护栏文本时的只读兜底（与内置 3 行禁工具护栏逐字一致）。 */
export const CONSOLE_PROMPTS_GUARD_FALLBACK_TEXT = [
  '当前会话处于纯文本叙事模式，请遵守以下约定：',
  '1. 只输出叙事正文，不要调用任何文件、终端、命令、网络或外部工具；',
  '2. 不要请求工具授权，也不要在回复里描述工具调用的过程；',
  '3. 如果你已经开始工具调用，请立即中止并改为纯文本继续回复。',
].join(String.fromCharCode(10));

/** 未识别内容提示条的两个按钮文案。 */
export const CONSOLE_PROMPTS_JUMP_RAW_TEXT = '去 Raw 检查';
export const CONSOLE_PROMPTS_DISCARD_TEXT = '丢弃未识别内容';
/** 「丢弃未识别内容」原地二次确认的武装态文案。 */
export const CONSOLE_PROMPTS_DISCARD_ARMED_TEXT = '确认丢弃？';
/** 丢弃成功提示。 */
export const CONSOLE_PROMPTS_DISCARD_DONE_TEXT =
  '已清除未识别片段，恢复仅按编辑器条目发送';
/** 原地二次确认窗口（毫秒，与既有二次点击确认一致）。 */
export const CONSOLE_PROMPTS_DISCARD_WINDOW_MS = 5_000;

/* ------------------------------------------------------------------ *
 * 会话作用域（全局默认 / 单个酒馆对话）文案与常量
 *
 * 红线：全部零方位词、零原生确认框；「恢复跟随全局」与既有「丢弃未识别内容」
 * 共用同一套 5 秒原地二次点击确认机制。
 * ------------------------------------------------------------------ */

/** 会话切换下拉框的固定 ID（单测 / 外部样式定位用）。 */
export const CONSOLE_PROMPTS_SCOPE_SELECT_ID = 'agy-console-prompt-scope-select';
/** 下拉框第 1 项：全局默认。 */
export const CONSOLE_PROMPTS_SCOPE_GLOBAL_LABEL = '全局默认（全部对话共用）';
/** 跟随全局态状态条标题。 */
export const CONSOLE_PROMPTS_SCOPE_FOLLOW_TEXT = '当前对话跟随全局默认';
/** 跟随全局态状态条说明。 */
export const CONSOLE_PROMPTS_SCOPE_FOLLOW_DESC =
  '正在沿用全局默认提示词，也可以为此对话单独定制一套互不影响的规则。';
/** 已定制态状态条标题。 */
export const CONSOLE_PROMPTS_SCOPE_CUSTOM_TEXT = '已为此对话单独定制';
/** 已定制态状态条说明。 */
export const CONSOLE_PROMPTS_SCOPE_CUSTOM_DESC =
  '修改仅对当前选中的对话生效，不影响全局默认与其他对话。';
/** 「从全局复制并定制」按钮文案。 */
export const CONSOLE_PROMPTS_SCOPE_COPY_GLOBAL_TEXT = '从全局复制并定制';
/** 「从空白开始定制」按钮文案。 */
export const CONSOLE_PROMPTS_SCOPE_START_EMPTY_TEXT = '从空白开始定制';
/** 「编辑全局默认」按钮文案。 */
export const CONSOLE_PROMPTS_SCOPE_EDIT_GLOBAL_TEXT = '编辑全局默认';
/** 「恢复跟随全局」按钮文案。 */
export const CONSOLE_PROMPTS_SCOPE_RESET_TEXT = '恢复跟随全局';
/** 「恢复跟随全局」原地二次点击确认的武装态文案。 */
export const CONSOLE_PROMPTS_SCOPE_RESET_ARMED_TEXT = '再次点击确认恢复';
/** 下拉框 / 状态条上的「已定制」标记。 */
export const CONSOLE_PROMPTS_SCOPE_CUSTOM_BADGE = '★ 已定制';
/** 下拉框当前对话选项的前缀。 */
export const CONSOLE_PROMPTS_SCOPE_ACTIVE_PREFIX = '当前 · ';
/** 下拉框无障碍标签（零方位词）。 */
export const CONSOLE_PROMPTS_SCOPE_SELECT_ARIA = '选择提示词生效的对话';
/** 服务端未给出标题时的「当前对话」兜底展示名。 */
export const CONSOLE_PROMPTS_SCOPE_ACTIVE_FALLBACK_LABEL = '当前对话';
/** 服务端未给出标题时的「已选对话」兜底展示名（非当前打开的酒馆对话）。 */
export const CONSOLE_PROMPTS_SCOPE_PICKED_FALLBACK_LABEL = '已选对话';
/** 开启单独定制成功提示。 */
export const CONSOLE_PROMPTS_SCOPE_ENABLED_NOTICE = '已为此对话开启单独定制';
/** 恢复跟随全局成功提示。 */
export const CONSOLE_PROMPTS_SCOPE_RESET_NOTICE = '已恢复跟随全局默认';
/** 开启 / 恢复单独定制的失败兜底文案。 */
export const CONSOLE_PROMPTS_SCOPE_FAILED_TEXT = '切换对话定制失败，请稍后重试';

/** 未识别内容提示条文案（数字一律千分位，零正文泄漏）。 */
export function formatPromptRawBannerText(
  strayCount: number,
  unrecognizedBytes: number,
): string {
  const count =
    Number.isFinite(strayCount) && strayCount > 0 ? Math.trunc(strayCount) : 0;
  const bytes =
    Number.isFinite(unrecognizedBytes) && unrecognizedBytes > 0
      ? Math.trunc(unrecognizedBytes)
      : 0;
  return (
    '存在编辑器未能识别的提示词（' +
    count.toLocaleString('en-US') +
    ' 处 · ' +
    bytes.toLocaleString('en-US') +
    ' B），将按 Raw 原样发给模型'
  );
}

/** 添加 / 编辑弹窗文案。 */
export const CONSOLE_PROMPTS_DIALOG_ADD_TITLE = '添加条目';
export const CONSOLE_PROMPTS_DIALOG_EDIT_TITLE = '编辑条目';
export const CONSOLE_PROMPTS_NAME_PLACEHOLDER = '条目标题';
export const CONSOLE_PROMPTS_CONTENT_PLACEHOLDER = '提示词正文…';
export const CONSOLE_PROMPTS_DIALOG_CANCEL_TEXT = '取消';
export const CONSOLE_PROMPTS_DIALOG_SAVE_TEXT = '保存';
/** 标题 / 正文缺失时的就地提示。 */
export const CONSOLE_PROMPTS_REQUIRED_TEXT = '标题和正文都要填写';
/** AGENTS.md 超限时就地拦阻文案。 */
export const CONSOLE_PROMPTS_TOO_LARGE_TEXT =
  'AGENTS.md 超出 24,000 B 上限，请精简后再保存';

/** 通用保存 / 读取状态文案。 */
export const CONSOLE_PROMPTS_SAVING_TEXT = '正在保存…';
export const CONSOLE_PROMPTS_SAVE_FAILED_TEXT = '提示词保存失败，请稍后重试';
export const CONSOLE_PROMPTS_LOADING_TEXT = '正在读取提示词编排…';
export const CONSOLE_PROMPTS_LOAD_FAILED_TEXT = '提示词编排读取失败，请稍后重试';
export const CONSOLE_PROMPTS_RETRY_TEXT = '重试';

/** 「↻ 刷新会话生效」请求进行中的按钮文案。 */
export const CONSOLE_PROMPTS_SESSION_REFRESHING_TEXT = '刷新中…';
/** 刷新会话生效的成功 / 失败提示。 */
export const CONSOLE_PROMPTS_SESSION_REFRESHED_TEXT =
  '已刷新会话，新 systemPrompt 已生效';
export const CONSOLE_PROMPTS_SESSION_REFRESH_FAILED_TEXT =
  '刷新会话失败，请稍后重试';

/** Raw 未保存离开拦截确认框文案。 */
export const CONSOLE_PROMPTS_UNSAVED_TITLE = '有未保存的改动';
export const CONSOLE_PROMPTS_UNSAVED_TEXT =
  '离开 Raw 自由编辑前，是否保存当前修改？选择「不保存」将丢弃改动并关闭自由编辑模式。';
export const CONSOLE_PROMPTS_UNSAVED_CANCEL_TEXT = '取消';
export const CONSOLE_PROMPTS_UNSAVED_DISCARD_TEXT = '不保存';
export const CONSOLE_PROMPTS_UNSAVED_SAVE_TEXT = '保存';

/**
 * 全部交互按钮的 data-agy-action（便于单测定位与外部样式覆盖）。
 *
 * 红线：新增值一律以 prompt-layer- 前缀收敛，绝不与既有 4 个页签冲突。
 */
export const CONSOLE_PROMPTS_ACTIONS = Object.freeze({
  add: 'prompt-layer-add',
  toggle: 'prompt-layer-toggle',
  edit: 'prompt-layer-edit',
  remove: 'prompt-layer-delete',
  moveUp: 'prompt-layer-move-up',
  moveDown: 'prompt-layer-move-down',
  reference: 'prompt-layer-ref',
  refStyle: 'prompt-layer-ref-style',
  tailMode: 'prompt-layer-tail-mode',
  tailFullPreset: 'toggle-tail-full-preset',
  triggerNow: 'prompt-layer-trigger-now',
  view: 'prompt-layer-view',
  rawSave: 'prompt-layer-raw-save',
  rawToggleEdit: 'prompt-layer-raw-edit',
  guardToggle: 'prompt-layer-guard',
  info: 'prompt-layer-info',
  jumpRaw: 'prompt-layer-jump-raw',
  discard: 'prompt-layer-discard',
  refreshSession: 'prompt-layer-refresh-session',
  scopeSelect: 'prompt-layer-scope-select',
  scopeCopyGlobal: 'prompt-layer-scope-copy-global',
  scopeStartEmpty: 'prompt-layer-scope-start-empty',
  scopeEditGlobal: 'prompt-layer-scope-edit-global',
  scopeReset: 'prompt-layer-scope-reset',
  dialogSave: 'prompt-layer-dialog-save',
  dialogCancel: 'prompt-layer-dialog-cancel',
  unsavedCancel: 'prompt-layer-unsaved-cancel',
  unsavedDiscard: 'prompt-layer-unsaved-discard',
  unsavedSave: 'prompt-layer-unsaved-save',
  passthroughCancel: 'prompt-layer-passthrough-cancel',
  passthroughJump: 'prompt-layer-passthrough-jump',
  passthroughConfirm: 'prompt-layer-passthrough-confirm',
  retry: 'prompt-layer-retry',
  toolReadPreset: 'prompt-layer-tool-read-preset',
  toolImportJson: 'prompt-layer-tool-import-json',
  toolAddCustom: 'prompt-layer-tool-add-custom',
  toolInfo: 'prompt-layer-tool-info',
  toolModeSkillFormat: 'prompt-layer-tool-mode-skill-format',
  toolModeNativeSkill: 'prompt-layer-tool-mode-native-skill',
  toolReadPolicy: 'prompt-layer-tool-read-policy',
  toolToggle: 'prompt-layer-tool-toggle',
  toolEdit: 'prompt-layer-tool-edit',
  toolRemove: 'prompt-layer-tool-delete',
  toolDialogSave: 'prompt-layer-tool-dialog-save',
  toolDialogCancel: 'prompt-layer-tool-dialog-cancel',
  toolImportSelectAll: 'prompt-layer-tool-import-select-all',
  toolImportInvert: 'prompt-layer-tool-import-invert',
  toolImportConfirm: 'prompt-layer-tool-import-confirm',
  toolImportCancel: 'prompt-layer-tool-import-cancel',
});

/* ------------------------------------------------------------------ *
 * 「账号与网页登录」文案常量（全部零方位词、零原生确认框）
 * ------------------------------------------------------------------ */

/** 控制中心「账号登录」卡片标题。 */
export const CONSOLE_AUTH_CARD_TITLE = '账号登录';
/** 账号信息行前缀（额度卡片与登录卡片共用）。 */
export const CONSOLE_ACCOUNT_LABEL_PREFIX = '当前账号：';
/** 确认未登录时的精简占位文案。 */
export const CONSOLE_ACCOUNT_EMPTY_TEXT = '未登录';
/** 登录状态尚未确认（如远端首次探测暂不可判定）时的中性展示文案。 */
export const CONSOLE_ACCOUNT_UNKNOWN_TEXT = '登录状态待确认';
/**
 * 已确认登录、但本次没能从官方横幅读到邮箱时的中性展示文案（#8）。
 *
 * 红线：绝不允许把它渲染成「未登录」——那会让有效登录态被误判成掉线。
 */
export const CONSOLE_ACCOUNT_SIGNED_IN_UNNAMED_TEXT = '已登录（未读到邮箱）';
/** 登录卡片取消按钮文案。 */
export const CONSOLE_AUTH_CANCEL_TEXT = '取消';
/** 账号展示名最大长度（超出截断，绝不撑破单行）。 */
export const CONSOLE_ACCOUNT_LABEL_MAX_LENGTH = 64;
/**
 * 账号刷新图标的静态内联 SVG 路径（常量，绝不含任何动态数据）。
 *
 * 红线：只有这类静态固定图标允许写进 innerHTML；动态文本一律 textContent。
 */
export const CONSOLE_ACCOUNT_REFRESH_GLYPH =
  '<path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1" />' +
  '<path d="M20.5 3.5v4.5h-4.5" />';
/** 账号手动刷新的服务端冷却窗口（秒，仅用于本地冷却判定，绝不常驻倒计时）。 */
export const CONSOLE_ACCOUNT_REFRESH_COOLDOWN_SEC = 30;
/** 账号手动刷新图标按钮的 data-action。 */
export const CONSOLE_ACCOUNT_REFRESH_ACTION = 'auth-refresh-account';
/**
 * 账号手动刷新按钮的 tooltip（#9：与额度区「刷新额度」彻底去歧义）。
 *
 * 红线：零方位词、与额度区按钮零语义重叠；明确说出「只刷新账号邮箱、不查额度」。
 */
export const CONSOLE_ACCOUNT_REFRESH_TOOLTIP = '刷新当前账号邮箱（不查额度）';
/** 账号手动刷新进行中的 tooltip。 */
export const CONSOLE_ACCOUNT_REFRESHING_TOOLTIP = '正在刷新当前账号邮箱…';
/** 账号手动刷新冷却期内重复点击时的一次性短提示（约 2.8 秒后自动隐藏）。 */
export const CONSOLE_ACCOUNT_REFRESH_COOLDOWN_HINT_TEXT = CONSOLE_QUOTA_COOLDOWN_HINT_TEXT;
/** 账号手动刷新成功提示。 */
export const CONSOLE_ACCOUNT_REFRESH_DONE_TEXT = '已刷新当前账号邮箱';
/**
 * #7：服务端「未能读取官方横幅邮箱，已保留当前账号显示。」的同源文案。
 *
 * 前端与服务端必须逐字一致，否则人类会以为刷新静默失败了。
 */
export const CONSOLE_ACCOUNT_KEPT_LABEL_NOTICE =
  '未能读取官方横幅邮箱，已保留当前账号显示。';
/** #7：原本就没有邮箱、本次也仍未读到时服务端回的同源文案。 */
export const CONSOLE_ACCOUNT_UNREAD_NOTICE = '官方 CLI 处于首次引导或响应超时，暂未读到邮箱。';
/**
 * #6（W7 实测结论）：命中官方首次终端引导页且确实没有邮箱时的同源可操作提示。
 *
 * 与后端 `ACP_AUTH_MESSAGES.accountOnboardingNoEmail` 逐字一致，
 * 让人类知道「已登录但暂未读到邮箱」以及可按需自行完成引导。
 */
export const CONSOLE_ACCOUNT_ONBOARDING_NO_EMAIL_NOTICE =
  '官方 CLI 尚未完成首次终端引导，当前已正常登录但暂未读到邮箱；如需显示邮箱，可按需运行一次 agy 完成引导。';
/** 账号手动刷新失败兜底提示。 */
export const CONSOLE_ACCOUNT_REFRESH_FAILED_TEXT = '刷新当前账号失败，请稍后重试';

/**
 * #5：控制中心「账号登录」卡片里的**额度刷新**按钮 data-action。
 *
 * 与账号探测小图标（{@link CONSOLE_ACCOUNT_REFRESH_ACTION}）严格区分：
 * 一个查额度、一个查邮箱，两者的动作、文案与提示词绝不重叠。
 */
export const CONSOLE_ACCOUNT_QUOTA_REFRESH_ACTION = 'account-quota-refresh';
/**
 * #5：账号区「刷新额度」按钮的 tooltip。
 *
 * 红线：零方位词；明确「查询官方剩余额度」与「账号区就近可点」两件事，
 * 与账号探测按钮的「刷新当前账号邮箱（不查额度）」彻底互斥。
 */
export const CONSOLE_ACCOUNT_QUOTA_REFRESH_TOOLTIP =
  '查询官方剩余额度（与「用量统计」页签同一份数据，按钮就近放在当前账号旁）';
/** #5：账号区「刷新额度」按钮加载态文案。 */
export const CONSOLE_ACCOUNT_QUOTA_BUSY_TOOLTIP = CONSOLE_QUOTA_BUSY_TEXT;

/** 额度卡片内的「网页登录 / 换号」快捷入口文案。 */
export const CONSOLE_QUOTA_AUTH_SHORTCUT_TEXT = '网页登录 / 换号';
/** 控制中心主操作「网页登录 / 切换账号」按钮文案。 */
export const CONSOLE_AUTH_START_TEXT = '网页登录 / 切换账号';
/** 「重载 ACP」按钮文案（桌面端在客户端切号后零重启重载）。 */
export const CONSOLE_AUTH_RECONNECT_TEXT = '重载 ACP';
/** 正在重载 ACP 的提示文案。 */
export const CONSOLE_AUTH_RECONNECT_BUSY_TEXT = '正在重载 ACP…';
/** 「退出登录」按钮默认文案。 */
export const CONSOLE_AUTH_LOGOUT_TEXT = '退出登录';
/** 「退出登录」原地二次确认态文案（5 秒自动复位）。 */
export const CONSOLE_AUTH_LOGOUT_ARMED_TEXT = '确认退出？';
/** 「退出登录」执行中按钮文案。 */
export const CONSOLE_AUTH_LOGOUT_BUSY_TEXT = '退出中…';
/** 「退出登录」成功提示文案。 */
export const CONSOLE_AUTH_LOGOUT_OK_TEXT = '已退出登录';
/** 「退出登录」失败兜底提示文案。 */
export const CONSOLE_AUTH_LOGOUT_FAILED_TEXT = '退出登录失败，请稍后重试';
/** 「退出登录」原地二次确认窗口（毫秒）。 */
export const CONSOLE_AUTH_LOGOUT_CONFIRM_MS = 5_000;
/** 「打开 Google 登录」链接按钮文案。 */
export const CONSOLE_AUTH_OPEN_LINK_TEXT = '打开 Google 登录';
/** 「复制链接」按钮文案。 */
export const CONSOLE_AUTH_COPY_LINK_TEXT = '复制链接';
/** 已复制链接的轻提示文案。 */
export const CONSOLE_AUTH_COPIED_TEXT = '登录链接已复制';
/** 剪贴板不可用时的降级提示文案。 */
export const CONSOLE_AUTH_COPY_FALLBACK_TEXT =
  '当前环境无法自动复制，请长按选中链接后手动复制';
/** 授权码输入框占位文案。 */
export const CONSOLE_AUTH_CODE_PLACEHOLDER = '粘贴授权码或回调网址';
/** 「完成登录」按钮文案。 */
export const CONSOLE_AUTH_SUBMIT_TEXT = '完成登录';
/** 提交中的按钮文案。 */
export const CONSOLE_AUTH_SUBMIT_BUSY_TEXT = '正在验证授权…';
/** 登录进行中的提示文案。 */
export const CONSOLE_AUTH_STARTING_TEXT = '正在发起网页登录…';
/** 登录成功的状态提示。 */
export const CONSOLE_AUTH_SUCCESS_TEXT = '登录成功，已自动重载 ACP 并刷新额度';
/** 登录取消成功的提示。 */
export const CONSOLE_AUTH_CANCELLED_TEXT = '已取消网页登录';
/** 重连成功的状态提示。 */
export const CONSOLE_AUTH_RECONNECT_OK_TEXT = '已重载 ACP 并刷新额度';
/** 登录链接已失效时的提示。 */
export const CONSOLE_AUTH_EXPIRED_TEXT = '登录链接已失效，请重新发起网页登录';
/** 授权码为空时的本地拦截提示。 */
export const CONSOLE_AUTH_CODE_REQUIRED_TEXT = '请先粘贴授权码或回调网址';
/** 未配置 Bridge 客户端时的提示。 */
export const CONSOLE_AUTH_NO_CLIENT_TEXT = '当前环境不支持网页登录';
/** 登录失败且服务端未给出可读文案时的兜底提示。 */
export const CONSOLE_AUTH_FAILED_TEXT = '网页登录失败，请稍后重试';
/** 登录链接节点 ID。 */
export const CONSOLE_AUTH_LINK_ID = 'agy-console-auth-link';
/** 授权码输入框节点 ID。 */
export const CONSOLE_AUTH_CODE_INPUT_ID = 'agy-console-auth-code';
/** 只读授权链接输入框节点 ID（极端环境下供人类手动选中复制）。 */
export const CONSOLE_AUTH_URL_INPUT_ID = 'agy-console-auth-url';
/** 只读授权链接输入框的无障碍名称（同时用作提示）。 */
export const CONSOLE_AUTH_URL_INPUT_ARIA_LABEL = '登录授权链接';

/* ------------------------------------------------------------------ *
 * 诊断日志 Tab 文案（全部零方位词，且一律纯静态，绝无拼接耗时）
 * ------------------------------------------------------------------ */

/**
 * 诊断日志级别筛选值。
 *
 * - `all`：服务端返回的全部条目（默认，含 `debug`）；
 * - `warn`：告警 + 报错；
 * - `error`：仅报错；
 * - `debug`：仅 Debug 详细日志（服务端开关关闭时该筛选天然为空态）。
 */
export type ConsoleLogLevelFilter = 'all' | 'warn' | 'error' | 'debug';

/** 级别筛选按钮组文案（顺序即渲染顺序）。 */
export const CONSOLE_LOG_FILTER_LABELS = {
  all: '全部',
  warn: '告警/报错',
  error: '仅报错',
  debug: 'Debug',
} as const;

/** 日志级别徽标文案（`debug` 为 W5 新增的详细日志级别）。 */
export const CONSOLE_LOG_LEVEL_LABELS = {
  debug: '调试',
  info: '信息',
  warn: '警告',
  error: '报错',
} as const;

/* ------------------------------------------------------------------ *
 * 「Debug 详细诊断日志」开关文案（默认关闭，纯按需切换）
 * ------------------------------------------------------------------ */

/** 开关标签文案。 */
export const CONSOLE_LOG_DEBUG_TOGGLE_TEXT = 'Debug 详细日志';
/** 开关说明（简短、零方位词）。 */
export const CONSOLE_LOG_DEBUG_TOGGLE_HINT = '默认关闭省性能，排障时开启';
/** 开关切换失败后的轻提示。 */
export const CONSOLE_LOG_DEBUG_TOGGLE_FAILED_TEXT =
  '切换 Debug 详细日志失败，已恢复原状态';
/** 开关请求进行中的无障碍提示。 */
export const CONSOLE_LOG_DEBUG_TOGGLE_BUSY_TEXT = '正在切换 Debug 详细日志…';
/** 开关切换成功的轻提示（开启 / 关闭各一条）。 */
export const CONSOLE_LOG_DEBUG_ON_TEXT = 'Debug 详细日志已开启，将记录更详细条目';
export const CONSOLE_LOG_DEBUG_OFF_TEXT = 'Debug 详细日志已关闭，已恢复默认性能';

/** 日志分类标签文案。 */
export const CONSOLE_LOG_CATEGORY_LABELS = {
  turn: '对话',
  diff: '增量',
  session: '会话',
  quota: '额度',
  auth: '账号',
  guard: '拦截',
  error: '报错',
  system: '系统',
} as const;

/** 「刷新」按钮文案（按需拉一次，绝不轮询）。 */
export const CONSOLE_LOG_REFRESH_TEXT = '刷新';
/** 「复制报告」按钮文案。 */
export const CONSOLE_LOG_COPY_TEXT = '复制报告';
/** 「清空」按钮文案。 */
export const CONSOLE_LOG_CLEAR_TEXT = '清空';
/** 复制进行中的按钮文案。 */
export const CONSOLE_LOG_COPY_BUSY_TEXT = '复制中…';
/** 清空进行中的按钮文案。 */
export const CONSOLE_LOG_CLEAR_BUSY_TEXT = '清空中…';
/** 诊断报告已复制提示。 */
export const CONSOLE_LOG_COPIED_TEXT = '诊断报告已复制到剪贴板';
/** 剪贴板不可用时的降级提示（绝不弹原生对话框）。 */
export const CONSOLE_LOG_COPY_FALLBACK_TEXT =
  '当前环境不支持自动复制，请手动选中诊断报告复制';
/** 报告为空时的提示。 */
export const CONSOLE_LOG_COPY_EMPTY_TEXT = '暂无可复制的诊断日志';
/** 清空成功提示。 */
export const CONSOLE_LOG_CLEARED_TEXT = '诊断日志已清空';
/** 清空失败提示。 */
export const CONSOLE_LOG_CLEAR_FAILED_TEXT = '清空诊断日志失败，请稍后重试';
/** 拉取失败提示。 */
export const CONSOLE_LOG_LOAD_FAILED_TEXT = '读取诊断日志失败，请稍后重试';
/** 官方额度刷新在 catch 分支（网络异常 / 服务端 5xx）的兜底提示。 */
export const CONSOLE_QUOTA_REFRESH_FAILED_TEXT = '官方额度查询失败，请稍后重试';
/** 正在读取提示。 */
export const CONSOLE_LOG_LOADING_TEXT = '正在读取诊断日志…';
/** 空态友好提示。 */
export const CONSOLE_LOG_EMPTY_TEXT = '暂无诊断日志（产生对话、刷新或报错后会自动记录）';
/** 错误代码缺失含义时的兜底说明。 */
export const CONSOLE_LOG_EXPLAIN_FALLBACK_TEXT =
  '该错误码暂无内置说明，可复制诊断报告进一步排查。';
/** 小箭头按钮的展开态 tooltip。 */
export const CONSOLE_LOG_EXPAND_TOOLTIP = '展开查看代码含义';
/** 小箭头按钮的收起态 tooltip。 */
export const CONSOLE_LOG_COLLAPSE_TOOLTIP = '收起代码含义';
/** 折叠态箭头字形。 */
export const CONSOLE_LOG_ARROW_COLLAPSED = '▸';
/** 展开态箭头字形。 */
export const CONSOLE_LOG_ARROW_EXPANDED = '▾';
/** 展开面板里的「可能含义」小标题。 */
export const CONSOLE_LOG_MEANING_LABEL = '可能含义';
/** 展开面板里的「脱敏参数」小标题。 */
export const CONSOLE_LOG_META_LABEL = '脱敏参数';
/** 小箭头按钮的无障碍标签。 */
export const CONSOLE_LOG_ARROW_ARIA_LABEL = '展开或收起该错误代码的可能含义';
/** 日志列表默认条数（与后端 limit 口径一致）。 */
export const CONSOLE_LOG_DEFAULT_LIMIT = 200;
/** 报告抬头文案。 */
export const CONSOLE_LOG_REPORT_TITLE = 'ACP 诊断日志报告';
/** 报告里「可能含义」的行首标签。 */
const CONSOLE_LOG_REPORT_MEANING_PREFIX = '  可能含义：';
/** 报告里「脱敏参数」的行首标签。 */
const CONSOLE_LOG_REPORT_META_PREFIX = '  脱敏参数：';
/** 报告里时间不可用时的占位。 */
const CONSOLE_LOG_REPORT_TIME_PLACEHOLDER = '--:--:--';
/* ------------------------------------------------------------------ *
 * 纯格式化函数（无副作用，便于单测直调）
 * ------------------------------------------------------------------ */

/** 去掉定点小数末尾多余的 0（1.60 → 1.6，1.00 → 1）。 */
function trimFixed(value: number, digits: number): string {
  const fixed = value.toFixed(digits);
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}

/**
 * 紧凑 Token 数：15600 → 15.6k，1000000 → 1M，79470000 → 79.47M。
 *
 * 负数 / NaN / 缺失一律收口为 0，绝不渲染 NaNk 这种脏值。
 */
export function formatCompactTokenCount(n: number): string {
  const numeric = Number(n);
  if (!Number.isFinite(numeric) || numeric <= 0) return '0';
  if (numeric >= 1_000_000) {
    const millions = numeric / 1_000_000;
    return trimFixed(millions, millions >= 100 ? 0 : 2) + 'M';
  }
  if (numeric >= 1_000) {
    return trimFixed(numeric / 1_000, 1) + 'k';
  }
  return String(Math.trunc(numeric));
}

/** 百分比文案（最多一位小数，70 → 70%）。 */
export function formatPercent(value: number | null | undefined): string {
  const numeric = Number(value);
  if (value === null || value === undefined || !Number.isFinite(numeric)) return '--';
  return trimFixed(Math.min(100, Math.max(0, numeric)), 1) + '%';
}

/** 上下文胶囊视图（纯数据）。 */
export interface ContextBadgeView {
  /** 胶囊正文，例如「上下文 1.6%」。 */
  text: string;
  /** 悬浮详情，例如「上下文：15.6k / 1M (1.6%) · 点击打开控制台」。 */
  tooltip: string;
  /** 告警级别：>= 85 危险，>= 70 警告，其余正常。 */
  level: 'normal' | 'warn' | 'danger';
  /** 占用百分比（0..100，保留一位小数）。 */
  percent: number;
}

/**
 * 计算外部状态栏上下文百分比胶囊（纯函数）。
 *
 * - percent = Math.min(100, Math.round((used / size) * 1000) / 10)；
 * - >= 85 危险（红），>= 70 警告（橙），其余正常；
 * - 无数据 / 分母非正时回落「上下文 --」，绝不显示 NaN%。
 */
export function formatContextBadge(
  usage: AcpContextUsage | null | undefined,
): ContextBadgeView {
  const normalized = normalizeAcpContextUsage(usage);
  if (!normalized) {
    return {
      text: '上下文 --',
      tooltip: '上下文占用暂不可用 · 点击打开控制台',
      level: 'normal',
      percent: 0,
    };
  }
  const percent = Math.min(
    100,
    Math.round((normalized.used / normalized.size) * 1000) / 10,
  );
  const level: ContextBadgeView['level'] =
    percent >= 85 ? 'danger' : percent >= 70 ? 'warn' : 'normal';
  return {
    text: '上下文 ' + trimFixed(percent, 1) + '%',
    tooltip:
      '上下文：' +
      formatCompactTokenCount(normalized.used) +
      ' / ' +
      formatCompactTokenCount(normalized.size) +
      ' (' +
      trimFixed(percent, 1) +
      '%) · 点击打开控制台',
    level,
    percent,
  };
}

/** 1970-01-01 及更早的重置时间一律视为「未消耗」。 */
const QUOTA_EPOCH_CUTOFF_MS = Date.UTC(1971, 0, 1);

/**
 * 官方额度重置倒计时文案（纯函数）。
 *
 * - 窗口缺失 → -；
 * - unused === true 或重置时间为空 / 1970 前后 → 未消耗 / 满额（绝不显示 1970 年）；
 * - 已过重置时间 → 已到达重置时间；
 * - 其余按相对倒计时展示，例如「3小时 12分后重置」/「5天 12小时后重置」。
 */
export function formatQuotaResetText(
  win: OfficialQuotaWindow | null | undefined,
  now: number = Date.now(),
): string {
  if (!win) return CONSOLE_QUOTA_NO_DATA_TEXT;
  if (win.unused === true) return CONSOLE_QUOTA_UNUSED_TEXT;
  const raw = String(win.resetAt ?? '').trim();
  if (!raw) return CONSOLE_QUOTA_UNUSED_TEXT;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return CONSOLE_QUOTA_UNUSED_TEXT;
  if (parsed <= QUOTA_EPOCH_CUTOFF_MS) return CONSOLE_QUOTA_UNUSED_TEXT;
  const diff = parsed - now;
  if (diff <= 0) return CONSOLE_QUOTA_REACHED_TEXT;
  const totalMinutes = Math.floor(diff / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? days + '天 ' + hours + '小时后重置' : days + '天后重置';
  }
  if (hours > 0) {
    return minutes > 0
      ? hours + '小时 ' + minutes + '分后重置'
      : hours + '小时后重置';
  }
  return minutes > 0 ? minutes + '分后重置' : '即将重置';
}

/* ------------------------------------------------------------------ *
 * 诊断日志纯格式化函数（无副作用，便于单测直调）
 * ------------------------------------------------------------------ */

/** 时钟文案 HH:MM:SS（时间戳非法时回落占位，绝不抛错）。 */
export function formatLogClockTime(ts: number): string {
  const numeric = Number(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return CONSOLE_LOG_REPORT_TIME_PLACEHOLDER;
  }
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return CONSOLE_LOG_REPORT_TIME_PLACEHOLDER;
  return (
    String(date.getHours()).padStart(2, '0') +
    ':' +
    String(date.getMinutes()).padStart(2, '0') +
    ':' +
    String(date.getSeconds()).padStart(2, '0')
  );
}

/** 级别徽标文案（脏值按「信息」收口）。 */
export function formatLogLevelLabel(level: unknown): string {
  const raw = String(level ?? '') as keyof typeof CONSOLE_LOG_LEVEL_LABELS;
  return CONSOLE_LOG_LEVEL_LABELS[raw] ?? CONSOLE_LOG_LEVEL_LABELS.info;
}

/** 分类标签文案（脏值按「系统」收口）。 */
export function formatLogCategoryLabel(category: unknown): string {
  const raw = String(category ?? '') as keyof typeof CONSOLE_LOG_CATEGORY_LABELS;
  return CONSOLE_LOG_CATEGORY_LABELS[raw] ?? CONSOLE_LOG_CATEGORY_LABELS.system;
}

/**
 * 把脱敏参数对象摊平成稳定的「键 / 值」列表（按原始键名排序，绝不抛错）。
 *
 * 只接受标量：对象 / 数组 / 函数等一律跳过，绝不把结构化数据塞进可见文本。
 */
export function formatLogMetaPairs(
  meta: Record<string, string | number | boolean> | null | undefined,
): Array<{ key: string; value: string }> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return [];
  const pairs: Array<{ key: string; value: string }> = [];
  for (const key of Object.keys(meta).sort()) {
    const raw = (meta as Record<string, unknown>)[key];
    if (typeof raw === 'string') {
      if (raw.length > 0) pairs.push({ key: String(key), value: raw });
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      pairs.push({ key: String(key), value: String(raw) });
    }
  }
  return pairs.filter((pair) => pair.key.length > 0);
}

/** 该条目是否需要展示「错误代码 + 小箭头」：有代码或有内置含义即可。 */
export function hasLogExplainable(
  entry: AcpDiagnosticLogEntry | null | undefined,
): boolean {
  if (!entry) return false;
  const code = String(entry.errorCode ?? '').trim();
  const explain = String(entry.errorExplanation ?? '').trim();
  return code.length > 0 || explain.length > 0;
}

/** 规整级别筛选入参：只认 warn / error / debug，其余一律 all。 */
export function normalizeLogLevelFilter(value: unknown): ConsoleLogLevelFilter {
  return value === 'warn' || value === 'error' || value === 'debug' ? value : 'all';
}

/**
 * 把任意脏级别收口成四档（渲染配色 / 筛选兜底共用）。
 *
 * 与 {@link normalizeAcpLogLevel} 同口径：只认 `debug` / `warn` / `error`，
 * 其余（含 `info` / 脏值）一律回落 `info`。
 */
export function normalizeConsoleLogLevel(
  value: unknown,
): 'debug' | 'info' | 'warn' | 'error' {
  return value === 'debug' || value === 'warn' || value === 'error' ? value : 'info';
}

/**
 * 生成本地脱敏纯文本诊断报告（供「复制报告」按钮与单测断言）。
 *
 * 红线：只输出时间 / 级别 / 分类 / 摘要 / 错误代码 / 可能含义 / 脱敏参数，
 * 绝不含会话正文、提示词原文或任何凭据。
 */
export function formatAcpDiagnosticReport(
  entries: ReadonlyArray<AcpDiagnosticLogEntry> | null | undefined,
): string {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return '';
  const lines: string[] = [
    CONSOLE_LOG_REPORT_TITLE,
    '共 ' + String(list.length) + ' 条 · 已脱敏',
  ];
  for (const entry of list) {
    const time = formatLogClockTime(Number(entry?.ts));
    const level = formatLogLevelLabel(entry?.level);
    const category = formatLogCategoryLabel(entry?.category);
    const code = String(entry?.errorCode ?? '').trim();
    const summary = String(entry?.summary ?? '').trim();
    const head = '[' + time + '] ' + level + ' · ' + category;
    lines.push(code ? head + ' · ' + code : head);
    if (summary) lines.push('  ' + summary);
    const explanation = String(entry?.errorExplanation ?? '').trim();
    if (explanation) {
      lines.push(CONSOLE_LOG_REPORT_MEANING_PREFIX + explanation);
    }
    const pairs = formatLogMetaPairs(entry?.meta);
    if (pairs.length > 0) {
      const flatten = pairs.map((pair) => pair.key + '=' + pair.value).join(', ');
      lines.push(CONSOLE_LOG_REPORT_META_PREFIX + flatten);
    }
  }
  return lines.join('\n');
}

/** 时钟文案 HH:mm（时间戳非法时回落 --:--）。 */
export function formatClockTime(ts: number): string {
  const numeric = Number(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) return '--:--';
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return '--:--';
  return (
    String(date.getHours()).padStart(2, '0') +
    ':' +
    String(date.getMinutes()).padStart(2, '0')
  );
}

/** 本地自然日键值 YYYY-MM-DD（时间戳非法时返回空串）。 */
export function formatLocalDateKey(ts: number): string {
  const numeric = Number(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return '';
  return (
    String(date.getFullYear()) +
    '-' +
    String(date.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(date.getDate()).padStart(2, '0')
  );
}

/**
 * 调用明细跨天分割行文案（按本地自然日计算）。
 *
 * - 当天：`今天 · MM-DD`
 * - 昨天：`昨天 · MM-DD`
 * - 前天：`前天 · MM-DD`
 * - 同年更早：`MM-DD`
 * - 跨年：`YYYY-MM-DD`
 */
export function formatDetailsDayDividerLabel(
  ts: number,
  referenceNowMs: number = Date.now(),
): string {
  const numeric = Number(ts);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  const target = new Date(numeric);
  if (Number.isNaN(target.getTime())) return '';

  const mmdd =
    String(target.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(target.getDate()).padStart(2, '0');
  const full = String(target.getFullYear()) + '-' + mmdd;

  const refNumeric = Number(referenceNowMs);
  if (!Number.isFinite(refNumeric) || refNumeric <= 0) return full;
  const ref = new Date(refNumeric);
  if (Number.isNaN(ref.getTime())) return full;

  const targetMid = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime();
  const refMid = new Date(
    ref.getFullYear(),
    ref.getMonth(),
    ref.getDate(),
  ).getTime();
  const dayDiff = Math.round((refMid - targetMid) / 86_400_000);

  if (dayDiff === 0) return '今天 · ' + mmdd;
  if (dayDiff === 1) return '昨天 · ' + mmdd;
  if (dayDiff === 2) return '前天 · ' + mmdd;
  return target.getFullYear() === ref.getFullYear() ? mmdd : full;
}

/** 官方额度的「上次更新时间」文案。 */
export function formatQuotaUpdatedAt(fetchedAt: number | null | undefined): string {
  const numeric = Number(fetchedAt);
  if (
    fetchedAt === null ||
    fetchedAt === undefined ||
    !Number.isFinite(numeric) ||
    numeric <= 0
  ) {
    return '尚未获取';
  }
  return '更新于 ' + formatClockTime(numeric);
}

/** 生成速度文案，例如 81.9 tok/s（缺失回落 --）。 */
export function formatTokenSpeed(value: number | null | undefined): string {
  const numeric = Number(value);
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(numeric) ||
    numeric <= 0
  ) {
    return '--';
  }
  return (numeric >= 100 ? numeric.toFixed(0) : numeric.toFixed(1)) + ' tok/s';
}

/** 首字延迟文案，例如 3.2s / 820ms（缺失回落 --）。 */
export function formatFirstTokenLatency(value: number | null | undefined): string {
  const numeric = Number(value);
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(numeric) ||
    numeric < 0
  ) {
    return '--';
  }
  if (numeric < 1000) return Math.round(numeric) + 'ms';
  return (numeric / 1000).toFixed(1) + 's';
}

/** 缓存命中率文案，例如 92.1%（缺失回落 --）。 */
export function formatCacheHitRate(value: number | null | undefined): string {
  const numeric = Number(value);
  if (value === null || value === undefined || !Number.isFinite(numeric)) return '--';
  return trimFixed(Math.min(100, Math.max(0, numeric)), 1) + '%';
}

/** 缓存命中率告警级别：>= 80% 绿，< 50% 橙，其余中性。 */
export function cacheHitRateLevel(
  value: number | null | undefined,
): 'good' | 'warn' | 'normal' {
  const numeric = Number(value);
  if (value === null || value === undefined || !Number.isFinite(numeric)) {
    return 'normal';
  }
  if (numeric >= 80) return 'good';
  if (numeric < 50) return 'warn';
  return 'normal';
}

/** 明细行的「上下文 / 思考 / 正文」合并文案，例如 15.6k / 478 / 385。 */
export function formatRecordBreakdown(record: AcpUsageLedgerRecord): string {
  return (
    formatCompactTokenCount(record?.contextUsed ?? 0) +
    ' / ' +
    formatCompactTokenCount(record?.thoughtTokens ?? 0) +
    ' / ' +
    formatCompactTokenCount(record?.outputTokens ?? 0)
  );
}

/** 排行条目按维度排序（纯函数，绝不改动入参数组）。 */
export function sortRankItems(
  items: readonly AcpUsageRankItem[],
  sort: ConsoleRankSort,
): AcpUsageRankItem[] {
  const value = (item: AcpUsageRankItem): number => {
    if (sort === 'speed') {
      return typeof item.avgTokensPerSec === 'number' &&
        Number.isFinite(item.avgTokensPerSec)
        ? item.avgTokensPerSec
        : -1;
    }
    if (sort === 'calls') return item.calls;
    return item.totalTokens;
  };
  return [...(items ?? [])].sort((left, right) => value(right) - value(left));
}
/* ------------------------------------------------------------------ *
 * 纯原生 <svg> 面积折线图
 * ------------------------------------------------------------------ */

/** 趋势图 viewBox 宽高。 */
const TREND_VIEW_WIDTH = 600;
const TREND_VIEW_HEIGHT = 180;
/** 趋势图内边距（起始侧留给 48M / 1.2B 级刻度文案，上沿留给峰值胶囊）。 */
const TREND_PADDING = { left: 54, right: 16, top: 38, bottom: 28 } as const;

/** 1e6 精度取整：抹掉 1.2000000000000002 这类浮点脏值。 */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * 全量级自适应纵轴刻度（纯函数，无副作用）。
 *
 * 目标：无论数据是几百、几十万、几千万还是几十亿 Token，纵轴都只画 5 条
 * 干净刻度（0 / step / 2step / 3step / max），且顶部预留 10%～12% 呼吸空间，
 * 保证曲线与峰值胶囊绝不顶破网格、绝不跌破 0 轴。
 *
 * - 非法 / 非正入参回落 { max: 4, ticks: [0, 1, 2, 3, 4] }；
 * - 其余按 1 / 1.2 / 1.5 / 2 / 2.5 / 3 / 4 / 5 / 6 / 8 / 10 倍的「好步长」上取整。
 */
export function computeNiceTrendYAxis(rawMax: number): {
  max: number;
  ticks: number[];
} {
  const numeric = Number(rawMax);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return { max: 4, ticks: [0, 1, 2, 3, 4] };
  }
  // 顶部留出 10%～12% 呼吸余量，保证峰值曲线绝不贴边。
  const target = numeric * 1.12;
  const rawStep = target / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const multipliers = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  let mult = multipliers[multipliers.length - 1]!;
  for (const candidate of multipliers) {
    if (candidate * magnitude >= rawStep) {
      mult = candidate;
      break;
    }
  }
  const step = round6(mult * magnitude);
  const max = round6(step * 4);
  return { max, ticks: [0, step, round6(step * 2), round6(step * 3), max] };
}

/** XML 转义（SVG 直接以字符串拼接，必须逐字转义）。 */
function escapeXml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 坐标保留两位小数，避免超长小数撑爆 SVG。 */
function round2(value: number): string {
  return (Math.round(value * 100) / 100).toString();
}

/**
 * 单调保形的平滑曲线路径（Fritsch-Carlson Monotone Cubic Hermite）。
 *
 * 相较 Catmull-Rom，单调三次赫米特插值在数学上**严格保形**：
 * 每段贝塞尔控制点的纵坐标都被夹紧在两端点的 [min, max] 之间，因此曲线
 * 既不会在峰值处向上冲出网格，也不会在低谷处跌破 0 轴。
 */
function buildSmoothPath(points: ReadonlyArray<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  const first = points[0]!;
  if (points.length === 1) {
    return 'M ' + round2(first.x) + ' ' + round2(first.y);
  }
  let path = 'M ' + round2(first.x) + ' ' + round2(first.y);
  if (points.length === 2) {
    const last = points[1]!;
    const dx = last.x - first.x;
    return (
      path +
      ' C ' +
      round2(first.x + dx / 3) +
      ' ' +
      round2(first.y) +
      ', ' +
      round2(last.x - dx / 3) +
      ' ' +
      round2(last.y) +
      ', ' +
      round2(last.x) +
      ' ' +
      round2(last.y)
    );
  }

  // 1) 每段割线斜率（分母兜底 1e-6，杜绝除零产生 Infinity / NaN）。
  const slopes: number[] = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    slopes.push((next.y - current.y) / Math.max(1e-6, next.x - current.x));
  }

  // 2) 节点切线：端点取邻段斜率，内部点按加权调和平均（极值 / 平段取 0）。
  const tangents: number[] = new Array(points.length);
  tangents[0] = slopes[0]!;
  tangents[points.length - 1] = slopes[slopes.length - 1]!;
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = slopes[index - 1]!;
    const current = slopes[index]!;
    if (previous * current <= 0) {
      tangents[index] = 0;
      continue;
    }
    const prevPoint = points[index - 1]!;
    const nextPoint = points[index + 1]!;
    const hPrev = Math.max(1e-6, points[index]!.x - prevPoint.x);
    const hNext = Math.max(1e-6, nextPoint.x - points[index]!.x);
    const wPrev = 2 * hNext + hPrev;
    const wNext = hNext + 2 * hPrev;
    tangents[index] = (wPrev + wNext) / (wPrev / previous + wNext / current);
  }

  // 3) Fritsch-Carlson 缩放：抑制任何可能的过冲。
  for (let index = 0; index < slopes.length; index += 1) {
    const slope = slopes[index]!;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const alpha = tangents[index]! / slope;
    const beta = tangents[index + 1]! / slope;
    const magnitude = alpha * alpha + beta * beta;
    if (magnitude > 9) {
      const tau = 3 / Math.hypot(alpha, beta);
      tangents[index] = tau * alpha * slope;
      tangents[index + 1] = tau * beta * slope;
    }
  }

  // 4) 转标准三次贝塞尔控制点，并把纵坐标夹紧在两端点之间（100% 保形）。
  for (let index = 0; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    const dx = next.x - current.x;
    const lower = Math.min(current.y, next.y);
    const upper = Math.max(current.y, next.y);
    const control1x = current.x + dx / 3;
    const control1y = Math.min(
      upper,
      Math.max(lower, current.y + (tangents[index]! * dx) / 3),
    );
    const control2x = next.x - dx / 3;
    const control2y = Math.min(
      upper,
      Math.max(lower, next.y - (tangents[index + 1]! * dx) / 3),
    );
    path +=
      ' C ' +
      round2(control1x) +
      ' ' +
      round2(control1y) +
      ', ' +
      round2(control2x) +
      ' ' +
      round2(control2y) +
      ', ' +
      round2(next.x) +
      ' ' +
      round2(next.y);
  }
  return path;
}

/** 空数据占位 SVG（温和提示，绝不渲染空坐标轴）。 */
function buildEmptyTrendSvg(): string {
  return [
    '<svg class="agy-console-trend-svg" viewBox="0 0 ' +
      TREND_VIEW_WIDTH +
      ' ' +
      TREND_VIEW_HEIGHT +
      '" role="img" aria-label="' +
      escapeXml(CONSOLE_TREND_EMPTY_TEXT) +
      '" preserveAspectRatio="none">',
    '<rect x="0" y="0" width="' +
      TREND_VIEW_WIDTH +
      '" height="' +
      TREND_VIEW_HEIGHT +
      '" rx="12" fill="rgba(59,130,246,0.06)" />',
    '<text x="' +
      TREND_VIEW_WIDTH / 2 +
      '" y="' +
      TREND_VIEW_HEIGHT / 2 +
      '" text-anchor="middle" dominant-baseline="middle" fill="rgba(148,163,184,0.85)" font-size="12">' +
      escapeXml(CONSOLE_TREND_EMPTY_TEXT) +
      '</text>',
    '</svg>',
  ].join('');
}

/**
 * 构建用量趋势面积折线图（纯原生 <svg> 字符串，零第三方库）。
 *
 * - 平滑贝塞尔曲线（Catmull-Rom 转 cubic）；
 * - 蓝色线性渐变填充面积；
 * - 虚线参考网格 + X 轴刻度标签；
 * - 峰值胶囊标牌（例如「峰值 09:00 · 13.12M」）；
 * - 每个数据点带 <title>，悬停即可看到精确数值；
 * - 空数据渲染温和占位提示。
 */
export function buildUsageTrendSvg(
  buckets: readonly AcpUsageTrendBucket[],
  peak: AcpUsageTrendBucket | null,
): string {
  const points = (buckets ?? []).filter(
    (bucket) =>
      Boolean(bucket) &&
      typeof bucket === 'object' &&
      Number.isFinite(Number(bucket.totalTokens)),
  );
  if (points.length === 0) return buildEmptyTrendSvg();

  const innerWidth = TREND_VIEW_WIDTH - TREND_PADDING.left - TREND_PADDING.right;
  const innerHeight = TREND_VIEW_HEIGHT - TREND_PADDING.top - TREND_PADDING.bottom;
  const maxValue = Math.max(
    0,
    ...points.map((bucket) => Math.max(0, Number(bucket.totalTokens) || 0)),
  );
  // 全量级自适应纵轴：从几百到上亿 Token 都只画 5 条干净刻度。
  const yAxis = computeNiceTrendYAxis(maxValue);
  const coordinates = points.map((bucket, index) => {
    const ratio = points.length === 1 ? 0.5 : index / (points.length - 1);
    const x = TREND_PADDING.left + ratio * innerWidth;
    const value = Math.max(0, Number(bucket.totalTokens) || 0);
    const ratioY = Math.min(1, Math.max(0, value / yAxis.max));
    const y = TREND_PADDING.top + innerHeight - ratioY * innerHeight;
    return { x, y, bucket };
  });

  const linePath = buildSmoothPath(coordinates);
  const baseline = TREND_PADDING.top + innerHeight;
  const firstPoint = coordinates[0]!;
  const lastPoint = coordinates[coordinates.length - 1]!;
  const areaPath =
    linePath +
    ' L ' +
    round2(lastPoint.x) +
    ' ' +
    round2(baseline) +
    ' L ' +
    round2(firstPoint.x) +
    ' ' +
    round2(baseline) +
    ' Z';

  const parts: string[] = [];
  parts.push(
    '<svg class="agy-console-trend-svg" viewBox="0 0 ' +
      TREND_VIEW_WIDTH +
      ' ' +
      TREND_VIEW_HEIGHT +
      '" role="img" aria-label="用量趋势面积折线图" preserveAspectRatio="none">',
  );
  parts.push(
    '<defs><linearGradient id="agy-console-trend-fill" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#3b82f6" stop-opacity="0.55" />' +
      '<stop offset="100%" stop-color="#3b82f6" stop-opacity="0.02" />' +
      '</linearGradient></defs>',
  );

  // 虚线参考网格 + 纵轴精确刻度（5 条：ticks[4] 在顶、ticks[0] = 0 在底）。
  for (let index = 0; index <= 4; index += 1) {
    const y = TREND_PADDING.top + (innerHeight / 4) * index;
    const tick = yAxis.ticks[4 - index] ?? 0;
    parts.push(
      '<line x1="' +
        TREND_PADDING.left +
        '" y1="' +
        round2(y) +
        '" x2="' +
        (TREND_VIEW_WIDTH - TREND_PADDING.right) +
        '" y2="' +
        round2(y) +
        '" stroke="rgba(148,163,184,0.16)" stroke-width="1" stroke-dasharray="4 6" />',
    );
    parts.push(
      '<text class="agy-console-trend-y-label" x="' +
        (TREND_PADDING.left - 8) +
        '" y="' +
        round2(y) +
        '" text-anchor="end" dominant-baseline="middle" fill="rgba(148,163,184,0.82)" font-size="10">' +
        escapeXml(tick === 0 ? '0' : formatCompactTokenCount(tick)) +
        '</text>',
    );
  }

  parts.push(
    '<path d="' +
      areaPath +
      '" fill="url(#agy-console-trend-fill)" stroke="none" />',
  );
  parts.push(
    '<path d="' +
      linePath +
      '" fill="none" stroke="#60a5fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />',
  );

  // X 轴刻度标签（最多 6 个，避免拥挤）。
  const labelStep = Math.max(1, Math.ceil(coordinates.length / 6));
  coordinates.forEach((point, index) => {
    if (index % labelStep !== 0 && index !== coordinates.length - 1) return;
    parts.push(
      '<text x="' +
        round2(point.x) +
        '" y="' +
        (TREND_VIEW_HEIGHT - 8) +
        '" text-anchor="middle" fill="rgba(148,163,184,0.85)" font-size="10">' +
        escapeXml(point.bucket.label) +
        '</text>',
    );
  });

  // 数据点（带 title，悬停即可查看精确数值）。
  for (const point of coordinates) {
    const title =
      point.bucket.label +
      ' · ' +
      formatCompactTokenCount(point.bucket.totalTokens) +
      ' Token · ' +
      String(point.bucket.calls ?? 0) +
      ' 次调用';
    parts.push(
      '<circle class="agy-console-trend-dot" cx="' +
        round2(point.x) +
        '" cy="' +
        round2(point.y) +
        '" r="3.2" fill="#0d1117" stroke="#60a5fa" stroke-width="1.8">' +
        '<title>' +
        escapeXml(title) +
        '</title></circle>',
    );
  }

  // 峰值胶囊标牌。
  const peakBucket =
    peak ??
    points.reduce<AcpUsageTrendBucket | null>(
      (best, item) =>
        best === null || item.totalTokens > best.totalTokens ? item : best,
      null,
    );
  if (peakBucket) {
    const peakPoint = coordinates.find((point) => point.bucket.key === peakBucket.key);
    if (peakPoint) {
      const label =
        '峰值 ' + peakBucket.label + ' · ' + formatCompactTokenCount(peakBucket.totalTokens);
      const width = Math.max(96, label.length * 7 + 22);
      const x = Math.min(
        Math.max(TREND_PADDING.left, peakPoint.x - width / 2),
        TREND_VIEW_WIDTH - TREND_PADDING.right - width,
      );
      // 峰值胶囊稳落顶部留白区：绝不遮挡曲线，也绝不顶破网格。
      const y = Math.max(6, Math.min(TREND_PADDING.top - 26, peakPoint.y - 30));
      parts.push(
        '<g class="agy-console-trend-peak">' +
          '<rect x="' +
          round2(x) +
          '" y="' +
          round2(y) +
          '" width="' +
          round2(width) +
          '" height="22" rx="11" fill="rgba(59,130,246,0.22)" stroke="rgba(96,165,250,0.65)" stroke-width="1" />' +
          '<text x="' +
          round2(x + width / 2) +
          '" y="' +
          round2(y + 15) +
          '" text-anchor="middle" fill="#bfdbfe" font-size="11">' +
          escapeXml(label) +
          '</text>' +
          '</g>',
      );
    }
  }

  parts.push('</svg>');
  return parts.join('');
}
/* ------------------------------------------------------------------ *
 * 弹窗控制器
 * ------------------------------------------------------------------ */


/** 弹窗可更新的状态字段。 */
export interface ConsoleModalStatePatch extends AcpVersionStatus {
  pluginVersion?: string;
  engineMode?: 'acp' | 'safe';
  lockedByEnv?: boolean;
  canRestartService?: boolean;
  acpSessionId?: string;
  bindingSummary?: string;
  contextUsage?: AcpContextUsage | null;
  quota?: OfficialQuotaSnapshot | null;
  statusText?: string;
  selectedModel?: string;
  /** 「兼容 assistant 续写预填」开关的实时状态（来自 STATUS_UPDATE 等推送）。 */
  compatAssistantPrefill?: boolean;
  /** 当前 ACP 会话保鲜策略（来自 STATUS_UPDATE 等推送）。 */
  acpSessionPolicy?: AcpSessionPolicy;
  /** 独立开关：大改自动洗白（来自 STATUS_UPDATE 等推送）。 */
  acpAutoCleanOnDirty?: boolean;
  /** 定期自动换新配置（来自 STATUS_UPDATE 等推送）。 */
  acpAutoRefresh?: AcpAutoRefreshConfig;
  /** 当前活跃对话在当前 ACP 会话内已完成的轮数（含划卡）。 */
  sessionTurnCount?: number;
  /** 当前长对话预设保活配置（来自 STATUS_UPDATE 等推送）。 */
  acpKeepAlive?: AcpKeepAliveConfig;
  /**
   * 是否已预约「下一轮立刻保活」（来自 HELLO / STATUS_UPDATE 的实时推送）。
   *
   * 下一轮发送完成后服务端推送 `false`，按钮即时复位为普通态。
   */
  keepAlivePendingOnce?: boolean;
  /**
   * 「立刻保活」请求要携带的酒馆聊天键（空串 = 由服务端按活跃聊天解析）。
   *
   * 只影响 `POST /ui/acp/keepalive-now` 的 `chatKey` 字段，绝不参与渲染。
   */
  keepAliveChatKey?: string;
  /** 明细行可点击打开提示词查看器时的回调目标会话（缺省用行内 sessionId）。 */
  currentSessionId?: string;
  /** 当前登录账号展示名（后端探测到的真实谷歌邮箱，空串 = 未读到邮箱）。 */
  accountLabel?: string;
  /**
   * 是否已确认登录（#8）。
   *
   * 为 `true` 且 `accountLabel` 为空时必须展示「已登录（未读到邮箱）」。
   */
  authenticated?: boolean;
  /** 账号三态（`unknown` 时展示「登录状态待确认」，避免首屏误报未登录）。 */
  authState?: 'authenticated' | 'unauthenticated' | 'unknown';
  /** 账号手动刷新的服务端冷却剩余秒数（由后端下发，缺省 0）。 */
  accountRefreshCooldownSec?: number;
  activeNodeId?: string;
  activeNodeName?: string;
  activeNodeType?: 'local' | 'remote';
  remoteNodeCount?: number;
  localAgyAvailable?: boolean;
  noAvailableNodes?: boolean;
  /** 阶段 1 后端就绪态检查快照（脱敏）。 */
  readiness?: BridgeReadiness | null;
  /** 是否运行在 Docker 纯远端模式。 */
  dockerRemoteOnly?: boolean;
  /** 服务端是否显式返回 multi_user_unsupported（HTTP 403）。 */
  multiUserUnsupported?: boolean;
  /** 动态恢复横幅（null 表示移除；缺省不改动）。 */
  recoveryBanner?: { reason: string; onRetry: () => Promise<void> } | null;
}

/** 事件绑定目标的最小形状（Fake DOM / 真实 DOM 通吃）。 */
interface EventTargetLike {
  addEventListener?: (type: string, listener: (event: any) => void) => void;
  removeEventListener?: (type: string, listener: (event: any) => void) => void;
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

/** localStorage 兼容形状（仅用到读取与写入两个方法）。 */
export interface ConsoleModalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type ConsoleCapabilities = AcpConsoleCapabilities;
export type { AcpConsoleCapabilities } from './acp-types.js';
export type AcpConsoleModalHandle = ConsoleModalHandle;

/** createConsoleModal 的可注入依赖。 */
export interface ConsoleModalOptions extends ConsoleModalStatePatch {
  capabilities?: Partial<ConsoleCapabilities>;
  showCaPemWebViewHint?: boolean;
  storageKeyPrefix?: string;
  client?: ConsoleModalClient;
  onQuotaRefreshed?: (opts: {
    ok: boolean;
    refreshed: boolean;
    cooldown: boolean;
    quota: OfficialQuotaSnapshot;
    accountLabel: string;
    authenticated: boolean;
  }) => void;
  document?: Document;
  /** 可注入窗口（读取视口尺寸用，缺省读全局 window）。 */
  win?: Window;
  /** 可选持久层（缺省安全读取 globalThis.localStorage；传 null 可强制纯内存模式）。 */
  storage?: ConsoleModalStorageLike | null;
  /** 轻提示（缺省静默）。 */
  toast?: (message: string) => void;
  /** 可注入时钟（单测用）。 */
  now?: () => number;
  /** 引擎模式切换回调（acp 表示切至 ACP，safe 表示切回安全模式）。 */
  onSwitchMode?: (mode: 'acp' | 'safe') => void | Promise<void>;
  /** 「清空本地统计」确认后的回调（缺省走 client.clearAcpUsage）。 */
  onClearUsage?: () => Promise<{ ok: boolean }> | { ok: boolean } | void;
  /** 提示词编排载荷加载或保存成功后回调（用于刷新临发包宏同步缓存）。 */
  onPromptLayersUpdated?: (payload: AcpPromptLayersApiPayload) => void;
  /** 可选注入酒馆上下文读取函数。 */
  getActivePresetContext?: () => unknown;
  /** 「重启服务」确认后的回调（缺省走 client.restartService）。 */
  onRestartService?: () =>
    | Promise<RestartServiceResponse>
    | RestartServiceResponse
    | void;
  /** 可选局域网访问状态拉取钩子（缺省走 client.getLanAccessStatus）。 */
  fetchLanAccessStatus?: () => Promise<LanAccessStatusResponse>;
  /** 可选局域网访问切换钩子（缺省走 client.setLanAccess）。 */
  updateLanAccess?: (payload: LanAccessUpdateRequest) => Promise<LanAccessUpdateResponse>;
  /**
   * 「调用明细」某一行的提示词查看回调（缺省不启用行点击）。
   *
   * 只有记录确实携带 sessionId 时才会触发，绝不给无主记录伪造入口。
   */
  onInspectPrompts?: (opts: {
    sessionId?: string; chatKey?: string; nodeId?: string;
    focusTurnNumber?: number; focusRecordId?: number;
  }) => void;
  /**
   * 账号 / 额度变化回调（网页登录、账号刷新、重载 ACP 成功之后触发）。
   *
   * acp-bootstrap.ts 借此同步状态栏额度胶囊 tooltip 里的账号名；
   * 回调自身抛错绝不影响弹窗渲染与后续交互。
   */
  onAccountLabelChange?: (opts: {
    accountLabel: string;
    /** 是否已确认登录（#8；状态栏 tooltip 据此渲染「已登录（未读到邮箱）」）。 */
    authenticated?: boolean;
  /** 账号三态（`unknown` 时展示「登录状态待确认」，避免首屏误报未登录）。 */
  authState?: 'authenticated' | 'unauthenticated' | 'unknown';
    quota?: OfficialQuotaSnapshot | null;
    reason?: 'login' | 'reconnect' | 'refresh' | 'logout';
  }) => void;
  /** 显式退出登录成功后的回调（用于同步清空状态栏与浏览器模型缓存）。 */
  onAuthLogout?: () => void;
  /**
   * ⚡ 立刻保活的请求实现（缺省走 `client.triggerAcpKeepAliveNow`）。
   *
   * 由 acp-bootstrap 透传，保持既有「依赖注入而非模块耦合」的风格；
   * 单测可直接注入假实现，绝不触碰真实网络。
   */
  triggerAcpKeepAliveNow?: (
    payload: AcpKeepAliveNowRequest,
  ) => Promise<AcpKeepAliveNowResponse>;
  /**
   * 惰性解析当前酒馆聊天键（每次点击「立刻保活」时才求值）。
   *
   * 惰性求值是硬要求：宿主在弹窗创建瞬间可能还没拿到聊天身份，
   * 且人类可能在两次点击之间切换了聊天。
   */
  resolveKeepAliveChatKey?: () => string;
  /**
   * 惰性解析酒馆当前真实打开的对话键（大厅未进对话时必须返回空串，绝不回落占位符）。
   * 缺省时回落 `resolveKeepAliveChatKey` 并自动过滤 `default` 等占位键。
   */
  resolvePromptActiveChatKey?: () => string;
  /**
   * 按需拉取酒馆真实最近聊天列表（用于提示词编排会话切换下拉框展示全部酒馆对话）。
   * 缺省或失败时静默降级为服务端候选列表。
   */
  listPromptScopeChats?: () => Promise<Array<{ chatKey: string; label: string }>>;
  /** 用户显式启用节点成功后触发（用于延迟绑定场景下即时绑定酒馆 API）。 */
  onNodeActivated?: (nodeId: string) => void | Promise<void>;
}

/** 弹窗控制器句柄。 */
export interface ConsoleModalHandle {
  /** 弹窗遮罩层根节点（恒存在，挂载由调用方负责）。 */
  root: HTMLElement;
  /** 打开弹窗（指定 Tab 时直达该 Tab；省略时恢复上次记忆 Tab，首次默认控制中心；收边态下会先自动展开）。 */
  open(initialTab?: ConsoleTab, options?: { restoreDetails?: boolean }): void;
  invalidateUsage(options?: { preserveDetailsFilter?: boolean }): void;
  invalidatePromptLayers(): void;
  /** 打开控制台并直接弹出「添加远端节点」对话框。 */
  openAddNode(): void;
  /** 关闭弹窗（同时隐藏边缘收起标签）。 */
  close(): void;
  /** 收起到浏览器边缘（隐藏面板，只保留边缘标签）。 */
  dock(): void;
  /** 从边缘标签展开悬浮窗。 */
  undock(): void;
  /** 是否处于边缘收起态。 */
  isDocked(): boolean;
  /** 打开 / 关闭切换（已展开时直接关闭；否则按指定或上次记忆 Tab 打开，首次默认控制中心）。 */
  toggle(initialTab?: ConsoleTab): void;
  /** 弹窗是否打开。 */
  isOpen(): boolean;
  /** 当前激活的 Tab。 */
  getActiveTab(): ConsoleTab;
  /** 当前周期（用量统计）。 */
  getActivePeriod(): AcpUsagePeriod;
  /** 当前周期（调用明细，独立于用量统计）。 */
  getDetailsPeriod(): AcpUsagePeriod;
  /** 合并状态并重渲染（弹窗关闭时只记录，不发任何请求）。 */
  updateState(patch: ConsoleModalStatePatch): void;
  /**
   * 服务重启完成后的恢复提示（收到新 HELLO 时由调用方触发）。
   *
   * 只做本地 UI 状态更新与一次轻提示，绝不发起任何网络请求。
   */
  notifyServiceRestarted(): void;
  /**
   * 按需刷新一次「诊断日志」（仅当弹窗已打开且停在「诊断日志」Tab 时真正发请求）。
   *
   * 给 SSE `ACP_TURN_ERROR` 的实时提示链路用：不在该 Tab 时零额外请求。
   */
  refreshLogsIfVisible(): void;
  /** 卸载：解绑全部事件、清理定时器并移除自建节点。 */
  dispose(): void;
}

function parseValidConsoleTab(value: unknown): ConsoleTab | null {
  return value === 'usage' ||
    value === 'details' ||
    value === 'control' ||
    value === 'prompts' ||
    value === 'logs'
    ? value
    : null;
}

function normalizeTab(value: unknown): ConsoleTab {
  return parseValidConsoleTab(value) ?? 'usage';
}

function resolveConsoleTabStorage(
  explicit?: ConsoleModalStorageLike | null,
): ConsoleModalStorageLike | null {
  if (explicit === null) return null;
  if (
    explicit &&
    typeof explicit.getItem === 'function' &&
    typeof explicit.setItem === 'function'
  ) {
    return explicit;
  }
  try {
    const candidate = (globalThis as { localStorage?: ConsoleModalStorageLike }).localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // 隐私模式 / 受限 iframe / Node 单测下访问 localStorage 可能抛错，安全退化为纯内存。
  }
  return null;
}

function normalizePeriod(value: unknown): AcpUsagePeriod {
  return value === '7d' || value === '30d' || value === 'all' ? value : 'today';
}

/** 保活配置逐字段比较（两者皆按同一归一化口径）。 */
export function keepAliveConfigsEqual(
  left: AcpKeepAliveConfig | null | undefined,
  right: AcpKeepAliveConfig | null | undefined,
): boolean {
  const a = normalizeAcpKeepAliveConfig(left);
  const b = normalizeAcpKeepAliveConfig(right);
  return (
    a.mode === b.mode &&
    a.intervalTurns === b.intervalTurns &&
    a.customText === b.customText
  );
}

/** 保活文本字数提示（千分位，与服务端上限逐字对齐）。 */
export function formatKeepAliveCounter(length: number): string {
  const numeric = Number(length);
  const safe = Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
  return (
    safe.toLocaleString('en-US') +
    ' / ' +
    CONSOLE_KEEP_ALIVE_TEXT_MAX_LENGTH.toLocaleString('en-US') +
    ' 字'
  );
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

/** 把 SVG 字符串注入容器（非浏览器 DOM 下安全退化为纯文本）。 */
function setMarkup(node: HTMLElement, markup: string): void {
  try {
    const target = node as unknown as { innerHTML?: unknown };
    if (typeof target.innerHTML === 'string') {
      target.innerHTML = markup;
      return;
    }
  } catch {
    // 忽略：下面的文本回落同样能给出可读结果。
  }
  node.textContent = markup;
}
/**
 * 创建「用量与控制台」弹窗控制器。
 *
 * 返回句柄可直接挂到外部状态栏的「控制台」按钮上；弹窗根节点由调用方
 * 挂载进文档（便于单测在 Fake DOM 下完整验证 DOM 契约）。
 */
export function createConsoleModal(
  options: ConsoleModalOptions = {},
): ConsoleModalHandle {
  const doc: Document =
    options.document ?? (globalThis as { document: Document }).document;
  const {
    localNode = true, engineModeSwitch = true, lanAccess: allowLanAccess = true,
    pairingExport = true, customCertificate = true, nodeSaveMode = 'save',
  } = options.capabilities ?? {};
  const storagePrefix = options.storageKeyPrefix ?? '';
  const localIds = localNode ? [LOCAL_NODE_ID] : [];
  const client = options.client;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  /** 当前毫秒时间戳（统一走可注入时钟，便于单测精确控制二次确认窗口）。 */
  const nowMs = (): number => {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  };
  const toast = typeof options.toast === 'function' ? options.toast : () => {};
  /** ⚡ 立刻保活的请求实现：优先用注入实现，其次回落 BridgeClient 方法。 */
  const requestKeepAliveNow = async (
    payload: AcpKeepAliveNowRequest,
  ): Promise<AcpKeepAliveNowResponse> => {
    if (typeof options.triggerAcpKeepAliveNow === 'function') {
      return options.triggerAcpKeepAliveNow(payload);
    }
    if (client) return client.triggerAcpKeepAliveNow(payload);
    return {
      ok: false,
      pending: false,
      effectiveKind: null,
      chatKey: String(payload.chatKey ?? ''),
      engineMode: 'acp',
      error: CONSOLE_KEEP_ALIVE_NOW_FAILED_TEXT,
    };
  };
  /** 惰性解析本次预约要携带的聊天键（空串 = 交给服务端按活跃聊天解析）。 */
  const resolveKeepAliveChatKey = (): string => {
    if (typeof options.resolveKeepAliveChatKey === 'function') {
      try {
        return String(options.resolveKeepAliveChatKey() ?? '').trim();
      } catch {
        return keepAliveChatKey;
      }
    }
    return keepAliveChatKey;
  };

  /* ---------------- 本地状态 ---------------- */
  const readRememberedTabFromStorage = (): ConsoleTab | null => {
    const store = resolveConsoleTabStorage(options.storage);
    if (!store) return null;
    try {
      return parseValidConsoleTab(store.getItem(storagePrefix + CONSOLE_LAST_TAB_STORAGE_KEY));
    } catch {
      return null;
    }
  };
  const writeRememberedTabToStorage = (tab: ConsoleTab): void => {
    const store = resolveConsoleTabStorage(options.storage);
    if (!store) return;
    try {
      store.setItem(storagePrefix + CONSOLE_LAST_TAB_STORAGE_KEY, tab);
    } catch {
      // 配额耗尽 / 隐私模式 / 受限 iframe 静默退化为内存记忆。
    }
  };

  let disposed = false;
  let opened = false;
  let rememberedTab: ConsoleTab | null = readRememberedTabFromStorage();
  let activeTab: ConsoleTab = rememberedTab ?? 'usage';
  const rememberTab = (tab: ConsoleTab): void => {
    rememberedTab = tab;
    writeRememberedTabToStorage(tab);
  };

  const readUsageNodeScopeFromStorage = (): string => {
    const store = resolveConsoleTabStorage(options.storage);
    if (!store) return USAGE_NODE_SCOPE_ACTIVE;
    try {
      const raw = String(store.getItem(storagePrefix + CONSOLE_USAGE_NODE_SCOPE_STORAGE_KEY) ?? '').trim();
      if (!localNode && raw === LOCAL_NODE_ID) return USAGE_NODE_SCOPE_ACTIVE;
      return raw || USAGE_NODE_SCOPE_ACTIVE;
    } catch {
      return USAGE_NODE_SCOPE_ACTIVE;
    }
  };

  const writeUsageNodeScopeToStorage = (scope: string): void => {
    const store = resolveConsoleTabStorage(options.storage);
    if (!store) return;
    try {
      store.setItem(storagePrefix + CONSOLE_USAGE_NODE_SCOPE_STORAGE_KEY, scope);
    } catch {
      // 存储受限时静默退化为内存态。
    }
  };

  let controlSubView: 'main' | 'advanced' = 'main';
  let advancedGroup: 'nodes' | 'engine' = 'nodes';
  let nodesLoaded = false;
  let nodesLoading = false;
  let activeNodeId =
    options.activeNodeId === '' || (!localNode && options.activeNodeId === LOCAL_NODE_ID)
      ? ''
      : String(options.activeNodeId ?? '').trim() || (localNode ? LOCAL_NODE_ID : '');
  let activeNodeName =
    String(options.activeNodeName ?? '').trim() || (activeNodeId ? (localNode ? '本地节点' : activeNodeId) : '未选择节点');
  let activeNodeType: 'local' | 'remote' = options.activeNodeType === 'remote' ? 'remote' : 'local';
  let localNodeAvailable = localNode && (options.localAgyAvailable !== undefined ? options.localAgyAvailable : options.noAvailableNodes !== true);
  let activeNodeAvailable =
    activeNodeId === ''
      ? false
      : activeNodeId === LOCAL_NODE_ID
        ? localNodeAvailable
        : true;
  let localNodeUnavailableReason = '';
  let noAvailableNodes = options.noAvailableNodes === true;
  let readiness: BridgeReadiness | null = options.readiness ?? null;
  let dockerRemoteOnly = options.dockerRemoteOnly === true;
  let multiUserUnsupported = options.multiUserUnsupported === true;
  let localAccountEmail = '';
  let remoteNodes: AcpRemoteNodePublicItem[] = [];
  let remoteNodeCountHint = Math.max(0, Math.trunc(Number(options.remoteNodeCount) || 0));
  let usageNodeScope = readUsageNodeScopeFromStorage();
  if (!localNode && !activeNodeId && usageNodeScope === USAGE_NODE_SCOPE_ACTIVE) {
    usageNodeScope = USAGE_NODE_SCOPE_ALL;
  }
  let usageNodeScopeTouched = false;
  let nodeSwitchBusyId = '';
  const nodeTestBusyIds = new Set<string>();
  const nodeTestResults = new Map<string, AcpNodeTestResponse>();
  let nodesNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  let nodeDeleteArmedId = '';
  let nodeDeleteArmedUntil = 0;
  let nodeDeleteConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let nodeExportPairingArmedUntil = 0;
  let nodeExportPairingConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let nodeExportPairingButton: HTMLButtonElement | null = null;
  let nodeDialogRevision = 0;
  let renderedNodeDialogRevision = -1;
  const markNodeDialogDirty = (): void => {
    nodeDialogRevision += 1;
  };
  const nodeDeleteButtons = new Map<string, HTMLButtonElement>();
  let nodeDialog: {
    mode: 'add' | 'edit';
    nodeId: string;
    pairingUri: string;
    pairingError: string;
    note: string;
    name: string;
    endpoint: string;
    secret: string;
    tlsCaPath: string;
    tlsCaPem: string;
    tlsCaPemTouched: boolean;
    allowInsecurePublicHttp: boolean;
    saving: boolean;
    testing: boolean;
    exportingPairing: boolean;
    exportPairingNotice: { tone: 'ok' | 'error'; text: string } | null;
    exportedPairingFallbackUri: string;
    error: string;
    testResult: AcpNodeTestResponse | null;
  } | null = null;
  let period: AcpUsagePeriod = 'today';
  let dashboard: AcpUsageDashboardResponse | null = null;
  let detailsPeriod: AcpUsagePeriod = 'today';
  let detailsDashboard: AcpUsageDashboardResponse | null = null;
  let quota: OfficialQuotaSnapshot | null = options.quota ?? null;
  let usageLoading = false;
  let detailsLoading = false;
  let quotaBusy = false;
  let rankKind: ConsoleRankKind = 'model';
  let rankSort: ConsoleRankSort = 'tokens';
  let modeConfirmExpanded = false;
  let engineMode: 'acp' | 'safe' = options.engineMode === 'acp' ? 'acp' : 'safe';
  let lockedByEnv = options.lockedByEnv === true;
  let canRestartService = options.canRestartService === true;
  let lanAccess: LanAccessStatusResponse | null = null;
  let lanAccessLoading = false;
  let lanAccessBusy = false;
  let lanWizardMode: 'closed' | 'enable' | 'disable' = 'closed';
  let lanAuthChoice: 'password' | 'no_password' = 'password';
  let lanUsernameDraft = 'user';
  let lanPasswordDraft = '';
  let lanNotice: { kind: 'ok' | 'error'; text: string } | null = null;
  let acpSessionId = String(options.acpSessionId ?? '').trim();
  let bindingSummary = String(options.bindingSummary ?? '').trim();
  let contextUsage = normalizeAcpContextUsage(options.contextUsage);
  let statusText = String(options.statusText ?? '').trim();
  let selectedModel = String(options.selectedModel ?? '').trim();
  /** 「兼容 assistant 续写预填」开关状态（默认关闭，由服务端推送同步）。 */
  let compatAssistantPrefill = options.compatAssistantPrefill === true;
  /** 开关请求进行中（期间禁用，防连点重复提交）。 */
  let prefillSaving = false;

  /* ---------------- Batch 2：会话保鲜 / 长对话保活本地状态 ---------------- */

  /** 当前生效的会话保鲜策略（缺省 `sticky`，由服务端推送同步）。 */
  let sessionPolicy: AcpSessionPolicy = normalizeAcpSessionPolicy(
    options.acpSessionPolicy,
  );
  /** 策略请求进行中（期间分段按钮只换文案，绝不重复提交）。 */
  let sessionPolicySaving = false;
  /** 独立开关：大改自动洗白（默认关闭，由服务端推送同步）。 */
  let autoCleanOnDirty = options.acpAutoCleanOnDirty === true;
  /** 独立洗白开关保存进行中。 */
  let autoCleanSaving = false;
  /** 服务端已生效的定期自动换新配置。 */
  let autoRefreshSaved: AcpAutoRefreshConfig = normalizeAcpAutoRefreshConfig(
    options.acpAutoRefresh,
  );
  /** 定期自动换新编辑草稿（非 null 且 dirty 时，SSE 推送不覆盖用户输入）。 */
  let autoRefreshDraft: AutoRefreshDraftInput | null = null;
  let autoRefreshDirty = false;
  let autoRefreshSaving = false;
  let autoRefreshNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 当前会话已完成轮数（用于自动换新面板进度展示）。 */
  let sessionTurnCount = Math.max(0, Math.trunc(Number(options.sessionTurnCount) || 0));
  /**
   * 「每轮无状态」二次确认截止时间戳（`0` = 当前不在确认态）。
   *
   * 首次点击只武装、绝不发请求；5 秒内再次点击才真正提交；
   * 超时 / 切档 / 关窗 / dispose 一律复位并清理定时器。
   */
  let statelessArmedUntil = 0;
  let statelessConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  /** 服务端已生效的保活配置（唯一可信真值，SSE 推送回写）。 */
  let keepAliveSaved: AcpKeepAliveConfig = normalizeAcpKeepAliveConfig(
    options.acpKeepAlive,
  );
  /**
   * 用户正在编辑的保活草稿（`null` = 当前没有未保存草稿）。
   *
   * 编辑保护的核心：草稿非 `null` 时后台 SSE 的 `updateState` 绝不覆盖，
   * 保证人类正在输入的多行文本不会被一次推送吞掉。
   */
  let keepAliveDraft: AcpKeepAliveConfig | null = null;
  /** 间隔输入框 / 多行文本框是否持有焦点（持焦期间同样不覆盖草稿）。 */
  let keepAliveEditing = false;
  /** 保活保存请求进行中。 */
  let keepAliveSaving = false;
  /** 保活保存的一次性轻反馈（成功绿 / 失败红，重绘后保留）。 */
  let keepAliveNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 多行文本框 / 间隔输入框的实时引用（重绘后重新绑定）。 */
  let keepAliveTextareaNode: HTMLTextAreaElement | null = null;
  let keepAliveIntervalNode: HTMLInputElement | null = null;
  let autoRefreshTurnsInputNode: HTMLInputElement | null = null;
  let autoRefreshContextInputNode: HTMLInputElement | null = null;
  /** 多行文本框的实时字数提示节点。 */
  let keepAliveCounterNode: HTMLElement | null = null;

  /* ---------------- ⚡ 立刻保活（一次性下轮保活）本地状态 ---------------- */

  /**
   * 是否已预约「下一轮立刻保活」。
   *
   * 唯一真值来自服务端 SSE 推送（`keepAlivePendingOnce`）；点击成功后用回执
   * 就地乐观更新，任何失败一律回滚，绝不留幻觉预约态。
   */
  let keepAlivePendingOnce = options.keepAlivePendingOnce === true;
  /** 「立刻保活」请求进行中（防重入，期间按钮禁用并显示「处理中…」）。 */
  let keepAliveNowBusy = false;
  /** 「立刻保活」的一次性轻反馈（成功 / 失败 / 取消，重绘后保留）。 */
  let keepAliveNowNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 目标酒馆聊天键（空串 = 由服务端按当前活跃聊天解析）。 */
  let keepAliveChatKey = String(options.keepAliveChatKey ?? '').trim();

  /** 当前生效的保活配置（有未保存草稿时以草稿为准，仅影响渲染）。 */
  const currentKeepAlive = (): AcpKeepAliveConfig =>
    keepAliveDraft ?? keepAliveSaved;
  /** 指定行点击时要用的目标会话 ID（空串表示按行内 sessionId 走）。 */
  let currentSessionId = String(options.currentSessionId ?? '').trim();

  /* ---------------- 账号与网页登录本地状态 ---------------- */

  /** 当前登录账号展示名（后端探测到的真实谷歌邮箱，空串 = 未读到邮箱）。 */
  let accountLabel = String(options.accountLabel ?? '').trim();
  /**
   * 是否已确认登录（#8）。
   *
   * `accountLabel` 为空**不**等于未登录：本字段为 `true` 时展示
   * {@link CONSOLE_ACCOUNT_SIGNED_IN_UNNAMED_TEXT}，只有 `false` 才展示「未登录」。
   */
  let authenticated =
    typeof options.authenticated === 'boolean' ? options.authenticated : Boolean(options.accountLabel);
  let authState: 'authenticated' | 'unauthenticated' | 'unknown' = authenticated
    ? 'authenticated'
    : options.authState === 'unknown'
      ? 'unknown'
      : 'unauthenticated';
  const resolveResponseAuthState = (
    res: { authState?: string; remoteAuthState?: string },
    isAuthenticated: boolean,
  ): 'authenticated' | 'unauthenticated' | 'unknown' => {
    if (isAuthenticated) return 'authenticated';
    const raw = res.remoteAuthState ?? res.authState;
    return raw === 'unknown' ? 'unknown' : 'unauthenticated';
  };
  /** 服务端最近一次下发的登录状态（waiting_code 时展开紧凑登录向导）。 */
  let authStatus: AcpAuthStatusResponse = createEmptyAcpAuthStatus();
  /** 「账号登录」卡片根节点（额度卡片快捷入口跳转后滚进可视区）。 */
  let authCardNode: HTMLElement | null = null;
  /** 网页登录发起 / 取消进行中。 */
  let authStarting = false;
  /** 授权码提交进行中（按钮显示「正在验证授权…」）。 */
  let authSubmitting = false;
  /** 重载 ACP 进行中。 */
  let authReconnecting = false;
  /** 显式退出登录进行中。 */
  let authLoggingOut = false;
  /** 退出登录原地二次确认窗口截止时间（毫秒，0 = 未武装）。 */
  let logoutArmedUntil = 0;
  let logoutConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let logoutTargetNodeId = '';
  /** 账号 UI 代际号：防晚到异步响应回写已完成的登出/切号结果。 */
  let authUiGeneration = 0;
  let accountRefreshToken = 0;
  let authStartToken = 0;
  let authSubmitToken = 0;
  let authReconnectToken = 0;
  let authLogoutToken = 0;
  let quotaRefreshToken = 0;
  /** 账号手动刷新进行中（期间图标旋转且禁用）。 */
  let accountRefreshing = false;
  let authStatusLoadToken = 0;
  const isAuthActionPending = (): boolean =>
    authStarting || authSubmitting || authReconnecting || authLoggingOut;
  const isRefreshBlocked = (): boolean =>
    isAuthActionPending() || accountRefreshing || quotaBusy || authStatus.state === 'waiting_code';

  const beginAuthAction = (): number => {
    ++authStatusLoadToken;
    ++accountRefreshToken;
    ++quotaRefreshToken;
    accountRefreshing = false;
    quotaBusy = false;
    return ++authUiGeneration;
  };
  /**
   * 账号手动刷新的本地冷却截止时间戳。
   *
   * 额度卡片与「账号登录」卡片共享同一份冷却：任一处刷新两边同步。
   * 冷却期内**绝不常驻倒计时**，也绝不禁用按钮：只在重复点击时短时提示一次。
   */
  let accountCooldownUntil = 0;
  /** 授权码输入框草稿与实机引用（提交成功后清空并原位复位）。 */
  let authCodeDraft = '';
  let authCodeNode: HTMLInputElement | null = null;
  /** 登录卡片的一次性状态提示（成功绿 / 失败红，重绘后保留）。 */
  let authNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 「调用明细」按酒馆对话筛选（空串 = 全部对话）。 */
  let detailsChatFilter = '';
  const pageSize = 150;
  let visibleLimit = pageSize;
  let detailsScroll = 0;
  type UsageIdentity = { nodeScope: string; activeNodeId: string };
  let loadedDetails: (UsageIdentity & { filter: string; period: AcpUsagePeriod }) | null = null;

  function usageIdentity(): UsageIdentity {
    return { nodeScope: usageNodeScope, activeNodeId };
  }

  function currentUsage(identity: UsageIdentity): boolean {
    return identity.nodeScope === usageNodeScope && identity.activeNodeId === activeNodeId;
  }

  function currentDetails(period: AcpUsagePeriod, filter: string): boolean {
    return !!loadedDetails && currentUsage(loadedDetails) &&
      loadedDetails.period === period && loadedDetails.filter === filter;
  }
  let archiveBusy = false;
  let confirmUntil = 0;
  let archiveConfirmTimer: ReturnType<typeof setTimeout> | undefined;

  function resetArchiveConfirmation(): void {
    confirmUntil = 0;
    clearTimeout(archiveConfirmTimer);
  }

  function resetUsageCache(): void {
    resetArchiveConfirmation();
    loadedDetails = null;
    visibleLimit = pageSize;
    detailsRequestSeq++;
    usageRequestSeq++;
    detailsLoading = usageLoading = false;
    detailsDashboard = dashboard = null;
  }

  function invalidateUsage(options?: { preserveDetailsFilter?: boolean }): void {
    if (disposed) return;
    if (!options?.preserveDetailsFilter) detailsChatFilter = '';
    resetUsageCache();
    if (!opened) return;
    if (activeTab === 'details') void loadDetails(detailsPeriod);
    if (activeTab === 'usage' || (activeTab === 'details' && !options?.preserveDetailsFilter)) void loadUsage(period);
  }

  async function archiveSelection(ref: string): Promise<void> {
    if (disposed || !opened || activeTab !== 'details' || archiveBusy || detailsLoading ||
        !client?.archiveAcpUsageChats || ref !== detailsChatFilter) return;
    const target = ref.startsWith('label:') ? { legacyLabels: [ref.slice('label:'.length)] }
      : isUsageChatRef(ref) ? { chatRefs: [ref] } : null;
    if (!target) return;
    if (Date.now() >= confirmUntil) {
      confirmUntil = Date.now() + 5000;
      clearTimeout(archiveConfirmTimer);
      archiveConfirmTimer = setTimeout(() => {
        confirmUntil = 0;
        if (!disposed && opened && activeTab === 'details') repaintDetailsTable();
      }, 5000);
      repaintDetailsTable();
      return;
    }
    resetArchiveConfirmation();
    archiveBusy = true;
    repaintDetailsTable();
    try {
      const result = await client.archiveAcpUsageChats(target);
      if (disposed) return;
      if (result.ok === true) {
        toast('已清理该对话明细，Token 与缓存统计已保留');
        invalidateUsage();
      } else {
        toast('清理失败，请稍后重试');
      }
    } catch {
      if (!disposed) toast('清理失败，请稍后重试');
    } finally {
      archiveBusy = false;
      if (!disposed && opened && activeTab === 'details') repaintDetailsTable();
    }
  }

  /* ---------------- 诊断日志本地状态（纯按需加载，零轮询） ---------------- */

  /** 最近一次成功拉取的日志响应（空态也保留，用于区分「加载中」与「确实没有」）。 */
  let logsData: AcpLogsResponse | null = null;
  /** 当前级别筛选（只影响下一次手动拉取，绝不后台轮询）。 */
  let logLevelFilter: ConsoleLogLevelFilter = 'all';
  /** 已展开含义面板的日志 ID 集合（前端内存态，切换条目不重置）。 */
  const expandedLogIds = new Set<number>();
  /** 日志请求飞行中（期间「刷新」按钮只换文案，绝不重复发请求）。 */
  let logsLoading = false;
  /** 「复制报告」进行中。 */
  let logsCopying = false;
  /** 「清空」进行中。 */
  let logsClearing = false;
  /* ---------------- 第 5 页签「提示词编排」本地状态 ---------------- */

  /** 服务端已生效的提示词编排配置（null = 尚未加载成功）。 */
  let promptConfig: AcpPromptLayersConfig | null = null;
  /** 是否已完成首次加载（含失败，用于区分「加载中」与「加载失败」）。 */
  let promptLoaded = false;
  let promptLoadedNodeKey: string | null = null;
  let promptGeneration = 0;
  /** 读取请求飞行中（期间只展示「正在读取提示词编排…」）。 */
  let promptLoading = false;
  /** 提示词读取递增序号（用于丢弃切聊 / 强制重载后迟到的旧响应，避免慢网竞态覆写）。 */
  let promptLoadSeq = 0;
  /** 最近一次读取失败的可读文案（空串 = 无错误）。 */
  let promptLoadError = '';
  /** 保存请求飞行中（期间按钮只换文案，绝不重复提交）。 */
  let promptSaving = false;
  /** 一次性状态提示（保存成功 / 失败，重绘后保留）。 */
  let promptNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 二级视图：分段编辑器 / Raw。 */
  let promptView: ConsolePromptsView = 'blocks';
  /** Raw 自由编辑是否已解锁（只读预览态为 false）。 */
  let promptRawTakeover = false;
  /** 进入自由编辑时的原样快照与当前草稿（决定「有没有改动」）。 */
  let promptRawBase: PromptLayersCompiledSections = {
    agents: '',
    systemPrompt: '',
    tail: '',
  };
  let promptRawDraft: PromptLayersCompiledSections = {
    agents: '',
    systemPrompt: '',
    tail: '',
  };
  /** Raw 视图的一次性提示（保存成功 / 超限拦阻）。 */
  let promptRawNotice: { tone: 'ok' | 'error'; text: string } | null = null;
  /** 是否展开只读的内置禁工具护栏。 */
  let promptGuardVisible = false;
  /** 接口下发的内置 3 行护栏原文（只读展示，绝不参与编辑与保存）。 */
  let promptGuardrailText = '';
  /** systemPrompt 是否已变更、需要提示「↻ 刷新会话生效」。 */
  let promptSysDirty = false;
  /** 刷新会话请求飞行中。 */
  let promptRefreshing = false;
  /** 尾部「⚡ 下轮触发」的预约态与请求态。 */
  let promptTailPending = false;
  let promptTailBusy = false;
  /** 添加 / 编辑条目弹窗（null = 关闭）。 */
  let promptDialog: {
    mode: 'add' | 'edit';
    section: PromptLayerSection;
    itemId: string;
    name: string;
    content: string;
    error: string;
  } | null = null;
  /** 「丢弃未识别内容」原地二次确认的武装分区与超时定时器。 */
  let promptDiscardArmedSection: PromptLayerSection | null = null;
  let promptDiscardTimer: ReturnType<typeof setTimeout> | null = null;
  /** Raw 未保存离开拦截：待执行的离开动作 + 确认框开关 + 就地错误。 */
  let promptPendingLeave: (() => void) | null = null;
  let promptUnsavedOpen = false;
  let promptUnsavedError = '';
  /** 结构化编辑会清理本区未识别游离内容时的二次确认弹窗（null = 关闭）。 */
  let promptPassthroughConfirm: {
    section: PromptLayerSection;
    apply: () => void;
  } | null = null;
  /** 当前作用域工具提示词落盘目录路径（后端下发，供精确估算 AGENTS.md 目录字节）。 */
  let promptLibraryScopeDir = '';
  /** 工具提示词新增 / 编辑弹窗状态（null = 关闭）。 */
  let promptToolDialog: {
    mode: 'add' | 'edit';
    itemId: string;
    name: string;
    description: string;
    content: string;
    enabled: boolean;
    error: string;
  } | null = null;
  /** 预设勾选导入弹窗状态（null = 关闭）。 */
  let promptToolImportDialog: {
    sourceKind: 'active_preset' | 'preset_json';
    presetName: string;
    entries: PresetCandidateEntry[];
    selectedIds: Set<string>;
    searchQuery: string;
    error: string;
  } | null = null;
  /** 工具提示词删除 5 秒原地二次确认状态（零 window.confirm）。 */
  let promptToolDeleteArmedId = '';
  let promptToolDeleteTimer: ReturnType<typeof setTimeout> | null = null;
  /** 「ⓘ」气泡的当前分区、固定态与两个悬停定时器。 */
  let promptInfoKey: PromptInfoKey | null = null;
  let promptInfoPinned = false;
  let promptInfoOpenTimer: ReturnType<typeof setTimeout> | null = null;
  let promptInfoCloseTimer: ReturnType<typeof setTimeout> | null = null;
  /** 重绘后失效的实时节点引用（Raw 字节数 / 未识别徽章 / 状态标签 / 弹窗计数）。 */
  let promptRawStatusNode: HTMLElement | null = null;
  let promptRawSaveNode: HTMLButtonElement | null = null;
  let promptRawNoticeNode: HTMLElement | null = null;
  let promptRawByteNodes: Partial<Record<PromptLayerSection, HTMLElement>> = {};
  let promptRawUnrecNodes: Partial<Record<PromptLayerSection, HTMLElement>> = {};
  let promptInfoAnchorNodes: Partial<Record<PromptInfoKey, HTMLElement>> = {};
  let promptDialogCountNode: HTMLElement | null = null;
  let promptDialogErrorNode: HTMLElement | null = null;
  /** 新建条目的自增序号（只在内存里保证 id 稳定唯一）。 */
  let promptItemSeq = 0;

  /* ---------------- 会话作用域（全局默认 / 单个酒馆对话）本地状态 ---------------- */

  /**
   * 当前编辑的提示词作用域。
   *
   * 默认选中逻辑：进到某个酒馆对话 → `'chat'`（自动带上对话键）；
   * 停在酒馆大厅（未进对话）→ `'global'`。绝不盲目替人类切走。
   */
  let promptScope: PromptLayersScope = 'global';
  /** 当前下拉选中的对话键（全局默认时为空串）。 */
  let promptScopeChatKey = '';
  /** 选中对话是否已单独定制（false = 跟随全局默认）。 */
  let promptScopeHasOverride = false;
  /** 选中对话是否已建立活跃 ACP 会话（大厅 / 首轮未发为 false）。 */
  let promptScopeHasActiveSession = false;
  /**
   * 服务端是否明确下发过 `hasActiveSession`。
   *
   * 关键：老服务端 / 老 mock 不带该字段时，绝不能被当成「明确没有会话」，
   * 否则既有 UI 单测会被锁成只读或再也测不出「↻ 换新会话生效」。
   */
  let promptScopeHasActiveSessionKnown = false;
  /** 服务端最近一次载荷是否明确下发 `systemPromptNeedsSessionRefresh` 及其值。 */
  let promptSysServerKnown = false;
  let promptSysServerValue = false;
  /** 服务端是否已启用多对话能力（返回过 `scope` 或 `chatScopes`）。 */
  let promptScopeMultiChatCapable = false;
  /** 下拉框候选对话列表（当前对话置顶 → 已定制 → 其余历史对话）。 */
  let promptScopeOptions: AcpPromptLayersChatScopeOption[] = [];
  /** 从插件只读端点拉回的酒馆真实全部对话列表（纯展示与精确 `chatKey` 映射）。 */
  let promptRecentChats: Array<{ chatKey: string; label: string }> = [];
  let promptRecentChatsLoading = false;
  /** 开启定制 / 恢复全局请求飞行中（期间按钮禁用，防连点）。 */
  let promptScopeBusy = false;
  /** 「恢复跟随全局」原地二次点击确认是否已武装。 */
  let promptScopeResetArmed = false;
  let promptScopeResetTimer: ReturnType<typeof setTimeout> | null = null;
  /** 人类是否手动在下拉框切过会话（避免非切聊重绘把选择跳回去）。 */
  let promptScopeUserPinned = false;

  /**
   * 常驻弹窗遮罩层（添加 / 编辑条目 + Raw 未保存确认框）。
   *
   * 挂在弹窗壳体内部（`#agy-console-modal` 下），重绘时只重建内容，
   * 绝不影响既有 4 个页签的 DOM 契约。
   */
  const promptOverlay = createNode(doc, 'div', 'agy-console-prompt-overlay agy-hidden');
  promptOverlay.id = CONSOLE_PROMPTS_OVERLAY_ID;
  promptOverlay.dataset.open = 'false';
  /** 常驻「ⓘ」气泡（三区共用一枚，无边框图标随悬停 / 固定切换高亮）。 */
  const promptInfoPopover = createNode(
    doc,
    'div',
    'agy-console-prompt-popover agy-hidden',
  );
  promptInfoPopover.id = CONSOLE_PROMPTS_INFO_POPOVER_ID;
  promptInfoPopover.setAttribute('role', 'tooltip');
  const promptInfoBody = createNode(doc, 'div', 'agy-console-prompt-popover-body');
  promptInfoPopover.append(promptInfoBody);

  /** 是否处于边缘收起态。 */
  let docked = false;
  /** 拖动中的位置与缩放后的尺寸（切换 Tab / 收边展开 / 关闭再打开全部保留）。 */
  let currentWidth = 0;
  let currentHeight = 0;
  let preferredWidth = 0;
  let preferredHeight = 0;
  let currentLeft = 0;
  let currentTop = 0;
  let hasPosition = false;
  let userMovedPosition = false;
  let dockTop = 0;
  let hasDockTop = false;
  let resizing = false;
  let dragging = false;
  let dockDragged = false;
  /** 排行卡片宿主节点 / 胶囊组引用：切换排行维度时只原地重绘卡片内容。 */
  let rankCardHost: HTMLElement | null = null;
  let rankKindGroup: HTMLElement | null = null;
  let rankSortGroup: HTMLElement | null = null;
  const onInspectPrompts =
    typeof options.onInspectPrompts === 'function' ? options.onInspectPrompts : null;

  /** 官方额度冷却截止时间戳（本地时钟，仅用于点击拦截判定，绝不常驻倒计时）。 */
  let cooldownUntil = 0;
  /**
   * 「Debug 详细诊断日志」开关的本地镜像（默认关闭）。
   *
   * 完全由服务端 `debugEnabled` 回执驱动：切换成功后才采纳响应值，
   * 失败时回滚到调用前的旧值，绝不让界面与后端状态分叉。
   */
  let debugEnabled = false;
  /** Debug 开关请求飞行中（期间禁用，绝不重复提交）。 */
  let debugToggling = false;
  /** 「清空本地统计」原地二次确认截止时间戳。 */
  let clearArmedUntil = 0;
  /** 局域网设置触发的重启（收到新 HELLO 后复位）。 */
  let restarting = false;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let restartWatchdog: ReturnType<typeof setTimeout> | null = null;

  let clearButton: HTMLButtonElement | null = null;
  let quotaRefreshButton: HTMLButtonElement | null = null;
  /**
   * 全部「刷新额度」按钮（额度卡片标题行 + 控制中心账号区，#5）。
   *
   * 两处共用同一套 `refreshQuota()` 回调、加载态、冷却态与结果反馈：
   * 点击任一处刷新后两边数据同步更新，绝不允许出现两份互不相干的额度请求。
   */
  let quotaRefreshButtons: HTMLButtonElement[] = [];
  /** 账号区独有文案的「刷新额度」按钮（title / aria-label 与额度卡片区分）。 */
  let accountQuotaRefreshButtons: HTMLButtonElement[] = [];
  /** 账号刷新图标按钮（额度卡片 / 登录卡片共享同一份状态）。 */
  let accountRefreshButtons: HTMLButtonElement[] = [];
  /**
   * 冷却期内重复点击时的一次性短提示节点与定时器。
   *
   * 两个提示各自独立：额度卡片标题行一枚，账号行（两处卡片）各一枚；
   * 隐藏时统一走 `hidden` 属性，隐藏态不占任何纵向空间。
   */
  let quotaCooldownHints: HTMLElement[] = [];
  let accountCooldownHints: HTMLElement[] = [];
  /** 账号冷却短提示的自动隐藏截止时间戳（0 = 当前不展示）；额度倒计时直接以 cooldownUntil 为真相源。 */
  let accountCooldownHintUntil = 0;
  let quotaCooldownHintTimer: ReturnType<typeof setTimeout> | null = null;
  let accountCooldownHintTimer: ReturnType<typeof setTimeout> | null = null;

  /* ---------------- 根节点骨架 ---------------- */
  const backdrop = createNode(doc, 'div', 'agy-console-backdrop agy-hidden');
  backdrop.id = CONSOLE_MODAL_BACKDROP_ID;
  backdrop.dataset.open = 'false';
  backdrop.dataset.docked = 'false';

  const modal = createNode(doc, 'div', 'agy-console-modal');
  modal.id = CONSOLE_MODAL_ID;
  modal.setAttribute('role', 'dialog');
  // 非阻塞悬浮层：外层透明穿透，绝不阻断底层酒馆操作。
  modal.setAttribute('aria-modal', 'false');
  modal.setAttribute('aria-label', CONSOLE_MODAL_TITLE);
  modal.dataset.open = 'false';
  modal.dataset.docked = 'false';

  /** 边缘收起标签（竖排黑曜石胶囊，点击一键展开）。 */
  const dockTab = createButton(doc, 'agy-console-dock agy-hidden', '');
  dockTab.id = CONSOLE_MODAL_DOCK_ID;
  dockTab.dataset.agyAction = 'undock';
  dockTab.dataset.open = 'false';
  dockTab.title = CONSOLE_UNDOCK_TOOLTIP;
  dockTab.setAttribute('aria-label', CONSOLE_UNDOCK_TOOLTIP);
  dockTab.append(
    createNode(doc, 'span', 'agy-console-dock-arrow', '‹'),
    createNode(doc, 'span', 'agy-console-dock-label', CONSOLE_DOCK_TAB_LABEL),
  );

  const head = createNode(doc, 'div', 'agy-console-head');
  const titleGroup = createNode(doc, 'div', 'agy-console-title-group');
  const title = createNode(doc, 'span', 'agy-console-title', CONSOLE_MODAL_TITLE);
  const versionBadge = createNode(
    doc,
    'span',
    'agy-console-version',
    `v${AGY_PLUGIN_VERSION}`,
  );
  versionBadge.dataset.agyRole = 'console-version';
  titleGroup.append(title, versionBadge);
  const headActions = createNode(doc, 'div', 'agy-console-head-actions');
  const dockButton = createButton(doc, 'agy-console-icon-btn agy-console-dock-btn', '');
  dockButton.dataset.agyAction = 'dock';
  dockButton.title = CONSOLE_DOCK_TOOLTIP;
  dockButton.setAttribute('aria-label', CONSOLE_DOCK_TOOLTIP);
  // 收边按钮纯图标化：圆角矩形边框 + 内部实心竖条，全部由 style.css 绘制。
  const dockGlyph = createNode(doc, 'span', 'agy-dock-glyph');
  dockGlyph.setAttribute('aria-hidden', 'true');
  dockGlyph.append(createNode(doc, 'span', 'agy-dock-glyph-bar'));
  dockButton.append(dockGlyph);
  const closeButton = createButton(
    doc,
    'agy-console-icon-btn agy-console-close',
    CONSOLE_CLOSE_BUTTON_TEXT,
  );
  closeButton.dataset.agyAction = 'close';
  closeButton.setAttribute('aria-label', CONSOLE_CLOSE_BUTTON_TOOLTIP);
  closeButton.title = CONSOLE_CLOSE_BUTTON_TOOLTIP;
  headActions.append(dockButton, closeButton);
  head.append(titleGroup, headActions);

  const tabBar = createNode(doc, 'div', 'agy-console-tabs');
  tabBar.setAttribute('role', 'tablist');
  const tabButtons = new Map<ConsoleTab, HTMLButtonElement>();
  (Object.keys(CONSOLE_TAB_LABELS) as ConsoleTab[]).forEach((tab) => {
    const button = createButton(doc, 'agy-console-tab', CONSOLE_TAB_LABELS[tab]);
    button.dataset.tab = tab;
    button.setAttribute('role', 'tab');
    button.addEventListener('click', () => {
      setTab(tab);
    });
    tabButtons.set(tab, button);
    tabBar.append(button);
  });

  const body = createNode(doc, 'div', 'agy-console-body');

  /* ---------------- 三个缩放手柄 ---------------- */
  const resizeE = createNode(doc, 'div', 'agy-console-resize-e');
  resizeE.dataset.agyAction = 'resize-e';
  const resizeS = createNode(doc, 'div', 'agy-console-resize-s');
  resizeS.dataset.agyAction = 'resize-s';
  const resizeSE = createNode(doc, 'div', 'agy-console-resize-se');
  resizeSE.dataset.agyAction = 'resize-se';

  // 第 5 页签的弹窗遮罩层 / ⓘ 气泡与既有骨架并列，绝不侵入既有 4 个页签的节点。
  modal.append(head, tabBar, body, promptOverlay, promptInfoPopover, resizeE, resizeS, resizeSE);
  let recoveryBannerNode: HTMLElement | null = null;
  const syncRecoveryBanner = (
    next: { reason: string; onRetry: () => Promise<void> } | null | undefined,
  ): void => {
    if (recoveryBannerNode) {
      recoveryBannerNode.remove();
      recoveryBannerNode = null;
    }
    if (!next) return;
    const banner = createNode(doc, 'div', 'agy-console-nodes-notice is-error', next.reason);
    banner.dataset.agyRecoveryBanner = 'true';
    const retry = createButton(doc, 'agy-console-btn', '重试');
    retry.dataset.agyAction = 'retry-recovery';
    retry.addEventListener('click', async () => {
      if (retry.disabled) return;
      retry.disabled = true;
      try {
        await next.onRetry();
      } catch {
        toast('恢复失败，请稍后重试。');
      } finally {
        retry.disabled = false;
      }
    });
    banner.append(retry);
    if (typeof modal.insertBefore === 'function') modal.insertBefore(banner, body);
    else modal.append(banner);
    recoveryBannerNode = banner;
  };
  if (options.recoveryBanner) syncRecoveryBanner(options.recoveryBanner);
  backdrop.append(modal, dockTab);

  /* ---------------- 视口与尺寸计算 ---------------- */

  const win: Window | undefined =
    options.win ?? (globalThis as unknown as { window?: Window }).window;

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
    const availWidth = Math.max(240, view.width - CONSOLE_VIEWPORT_GUTTER * 2);
    const availHeight = Math.max(220, view.height - CONSOLE_VIEWPORT_GUTTER * 2);
    const effectiveMinWidth = Math.min(CONSOLE_MODAL_MIN_WIDTH, availWidth);
    const effectiveMinHeight = Math.min(CONSOLE_MODAL_MIN_HEIGHT, availHeight);
    const wantWidth = Number.isFinite(width)
      ? Math.round(width)
      : CONSOLE_MODAL_DEFAULT_WIDTH;
    const wantHeight = Number.isFinite(height)
      ? Math.round(height)
      : CONSOLE_MODAL_DEFAULT_HEIGHT;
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
    const gutter = CONSOLE_VIEWPORT_GUTTER;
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

  const applySize = (
    width: number,
    height: number,
    opts?: { recordPreferred?: boolean },
  ): void => {
    const next = clampSize(width, height);
    currentWidth = next.width;
    currentHeight = next.height;
    if (opts?.recordPreferred) {
      preferredWidth = next.width;
      preferredHeight = next.height;
    }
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
    if (docked) return;
    const view = readViewport();
    const size = clampSize(
      currentWidth > 0 ? currentWidth : CONSOLE_MODAL_DEFAULT_WIDTH,
      currentHeight > 0 ? currentHeight : CONSOLE_MODAL_DEFAULT_HEIGHT,
    );
    if (!hasPosition) {
      const left = Math.max(
        CONSOLE_VIEWPORT_GUTTER,
        Math.round((view.width - size.width) / 2),
      );
      const top = Math.max(
        CONSOLE_VIEWPORT_GUTTER,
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
    const view = readViewport();
    return clampSize(
      Math.min(CONSOLE_MODAL_DEFAULT_WIDTH, view.width * 0.92),
      Math.min(CONSOLE_MODAL_DEFAULT_HEIGHT, view.height * 0.84),
    );
  };

  /* ---------------- 拖拽缩放（pointerdown + setPointerCapture） ---------------- */

  const startResize = (mode: 'e' | 's' | 'se', event: any): void => {
    if (disposed || resizing || docked) return;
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
        { recordPreferred: true },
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
    if (disposed || resizing || dragging || docked) return;
    if (typeof event?.button === 'number' && event.button !== 0) return;
    const rawTarget = event?.target as { closest?: (sel: string) => unknown } | null;
    if (rawTarget && typeof rawTarget.closest === 'function') {
      if (
        rawTarget.closest(
          'button, input, select, textarea, a, .agy-console-head-actions',
        )
      ) {
        return;
      }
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
      if (dx !== 0 || dy !== 0) userMovedPosition = true;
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
        if (handle && typeof handle.releasePointerCapture === 'function') {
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
    const baseTop = hasDockTop ? dockTop : Math.round(view.height * 0.56);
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
   * 直接按视口高度算出互不重叠的像素值：控制台标签排在提示词标签之后，
   * 且始终给底部输入区留出安全余量。
   */
  const resolveDockTop = (view: { height: number }): number => {
    const preferred = Math.max(
      Math.round(view.height * 0.56),
      Math.round(view.height * 0.28) + 124,
    );
    return Math.min(
      preferred,
      Math.max(16, view.height - 96),
    );
  };

  const dock = (): void => {
    if (disposed || !opened || docked) return;
    docked = true;
    clearQuotaCooldownTick();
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
    ensureInitialPosition();
    paintCooldownHints();
    scheduleQuotaCooldownTick();
  };

  /* ---------------- 通用小组件 ---------------- */

  const sectionCard = (
    titleText: string,
  ): { card: HTMLElement; content: HTMLElement } => {
    const card = createNode(doc, 'section', 'agy-console-card');
    const header = createNode(doc, 'div', 'agy-console-card-head');
    const heading = createNode(doc, 'span', 'agy-console-card-title', titleText);
    header.append(heading);
    const content = createNode(doc, 'div', 'agy-console-card-body');
    card.append(header, content);
    return { card, content };
  };

  const meterBar = (
    percent: number,
    tone: 'blue' | 'orange' | 'green' | 'red',
  ): HTMLElement => {
    const track = createNode(doc, 'div', 'agy-console-meter');
    const fill = createNode(doc, 'i', 'agy-console-meter-fill agy-console-tone-' + tone);
    const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
    fill.style.width = clamped + '%';
    track.append(fill);
    track.dataset.percent = String(Math.round(clamped));
    return track;
  };

  /** 按剩余百分比取色调：越少越危险。 */
  const remainingTone = (percent: number): 'green' | 'orange' | 'red' => {
    if (percent >= 70) return 'green';
    if (percent >= 30) return 'orange';
    return 'red';
  };

  const pillGroup = <T extends string>(
    items: ReadonlyArray<{ value: T; label: string }>,
    active: T,
    onPick: (value: T) => void,
    className: string,
  ): HTMLElement => {
    const group = createNode(doc, 'div', className);
    group.setAttribute('role', 'group');
    for (const item of items) {
      const button = createButton(
        doc,
        'agy-console-pill' + (item.value === active ? ' is-active' : ''),
        item.label,
      );
      button.dataset.value = item.value;
      button.setAttribute('aria-pressed', item.value === active ? 'true' : 'false');
      button.addEventListener('click', () => onPick(item.value));
      group.append(button);
    }
    return group;
  };

  /** 就地同步胶囊组的激活态（不重建节点，绝不丢焦点）。 */
  const syncPillGroup = (group: HTMLElement | null, active: string): void => {
    if (!group) return;
    for (const child of group.children) {
      const button = child as unknown as {
        dataset?: { value?: string };
        classList?: { toggle: (name: string, force?: boolean) => boolean };
        setAttribute: (name: string, value: string) => void;
      };
      const matched = button?.dataset?.value === active;
      button.classList?.toggle('is-active', matched);
      button.setAttribute('aria-pressed', matched ? 'true' : 'false');
    }
  };

  /* ---------------- 数据加载（纯按需，绝不轮询） ---------------- */

  /**
   * 把服务端下发的额度冷却秒数落到本地截止时间戳，并在控制台打开期间驱动实时滚动倒计时。
   *
   * 红线：只**延长**本地冷却，绝不因为一次 0 冷却的投影把人类刚点出来的
   * 30 秒保护期提前解除。
   */
  const syncQuotaCooldown = (seconds: unknown): void => {
    const sec = Math.max(0, Math.trunc(Number(seconds) || 0));
    if (sec <= 0) return;
    cooldownUntil = Math.max(cooldownUntil, now() + sec * 1000);
    paintCooldownHints();
    scheduleQuotaCooldownTick();
  };

  /**
   * 用量看板请求序号：只允许**最后一次**发起的周期请求落地。
   *
   * 人类快速连点「今日 → 本周 → 本月」时，三次请求可能乱序返回；没有这道
   * 闸门时先发的旧周期响应会覆盖后发的新周期，图表与周期按钮直接对不上。
   */
  let usageRequestSeq = 0;
  let detailsRequestSeq = 0;

  /** 同步用量看板响应中附带的额度 / 账号元数据（两个 Tab 共用同源口径）。 */
  const syncMetadataFromDashboard = (response: AcpUsageDashboardResponse): void => {
    if (response.quota) {
      quota = response.quota;
      syncQuotaCooldown(response.quota.cooldownRemainingSec);
    }
    // 用量看板可能带回当前登录账号：只采纳非空真实值，绝不用占位覆盖；
    // 账号真的变化时同步给状态栏额度胶囊 tooltip（只同步账号，绝不回灌旧额度）。
    //
    // #8 / W8 U-10：`accountLabel` 与 `authenticated` 必须**同源更新**，
    // 服务端本轮明确回空串时必须按同一套规则重新判定，绝不残留上一轮的已登录态。
    const previousLabel = accountLabel;
    const previousAuthenticated = authenticated;
    accountLabel = response.accountLabel || '';
    authenticated = resolveAuthStatusAuthenticated(response);
    authState = resolveResponseAuthState(response, authenticated);
    if (previousLabel !== accountLabel || previousAuthenticated !== authenticated) {
      emitAccountChange(false);
    }
    syncAccountCooldown(response.accountCooldownRemainingSec);
  };

  // 统计数据可独立渲染，但认证动作或手动刷新期间发出的请求不能回填账号与额度。
  const captureDashboardMetadataGuard = () => {
    const generation = authUiGeneration;
    const nodeId = activeNodeId;
    const readToken = authStatusLoadToken;
    const allowed = !isAuthActionPending() && !accountRefreshing && !quotaBusy;
    return () => allowed && generation === authUiGeneration && nodeId === activeNodeId &&
      readToken === authStatusLoadToken && !isAuthActionPending();
  };

  const loadUsage = async (nextPeriod: AcpUsagePeriod): Promise<void> => {
    if (disposed || !client) return;
    const canSyncMetadata = captureDashboardMetadataGuard();
    const identity = usageIdentity();
    const seq = ++usageRequestSeq;
    usageLoading = true;
    render();
    try {
      const response = await client.getAcpUsageDashboard(nextPeriod, {
        nodeScope: identity.nodeScope, includeRecords: false,
      });
      // 竞态守卫：已销毁 / 已有更新请求 / 响应周期与本次请求不符，一律丢弃。
      if (disposed || seq !== usageRequestSeq || !currentUsage(identity) || response.period !== nextPeriod) return;
      dashboard = response;
      if (canSyncMetadata()) syncMetadataFromDashboard(response);
    } catch {
      // 请求失败只保留既有快照，绝不弹错打断阅读。
    } finally {
      // 只有最后一次请求才有权收掉加载态：过期请求若在这里清标志，
      // 会把仍在飞行中的新周期请求误标成「已加载完成」。
      if (seq === usageRequestSeq) {
        usageLoading = false;
        if (!disposed) render();
      }
    }
  };

  const loadDetails = async (nextPeriod: AcpUsagePeriod, cursor?: string): Promise<void> => {
    if (disposed || !client) return;
    const canSyncMetadata = captureDashboardMetadataGuard();
    const identity = usageIdentity();
    const filter = detailsChatFilter;
    const validCursor = () => currentDetails(nextPeriod, filter) && cursor === detailsDashboard?.nextCursor;
    if (cursor && !validCursor()) return;
    const seq = ++detailsRequestSeq;
    if (!cursor) {
      visibleLimit = pageSize;
      resetArchiveConfirmation();
    }
    detailsLoading = true;
    render();
    try {
      const response = await client.getAcpUsageDashboard(nextPeriod, {
        nodeScope: identity.nodeScope, limit: pageSize,
        ...(filter ? { chatRef: filter.replace(/^label:/, '') } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (disposed || seq !== detailsRequestSeq || !currentUsage(identity) ||
          filter !== detailsChatFilter || (cursor && !validCursor()) ||
          response.period !== nextPeriod || !response.ok) return;
      if (filter && !collectChatOptions(response).some(item => item.key === filter)) {
        detailsChatFilter = '';
        resetArchiveConfirmation();
        if (isPaged(response)) {
          void loadDetails(nextPeriod);
          return;
        }
      }
      loadedDetails = { ...identity, period: nextPeriod, filter: detailsChatFilter };
      if (cursor && detailsDashboard) {
        const merged = new Map(detailsDashboard.records.map(record => [record.id, record]));
        for (const record of response.records) merged.set(record.id, record);
        detailsDashboard = { ...response, records: Array.from(merged.values()) };
      } else {
        detailsDashboard = response;
      }
      if (canSyncMetadata()) syncMetadataFromDashboard(response);
    } catch {
      // 请求失败只保留既有快照，绝不弹错打断阅读。
    } finally {
      if (seq === detailsRequestSeq) {
        detailsLoading = false;
        if (!disposed) render();
      }
    }
  };

  const refreshQuota = async (): Promise<void> => {
    if (disposed || !client || isRefreshBlocked()) return;
    // 红线：冷却期内点击一律前端拦截，绝不发起任何网络请求。
    if (remainingCooldownSec() > 0) {
      showQuotaCooldownHint();
      return;
    }
    ++authStatusLoadToken;
    const reqQuotaToken = ++quotaRefreshToken;
    const reqGen = authUiGeneration;
    const reqNodeId = activeNodeId;
    const isCurrent = () => !disposed && reqQuotaToken === quotaRefreshToken &&
      reqGen === authUiGeneration && reqNodeId === activeNodeId;
    quotaBusy = true;
    render();
    try {
      const response = await client.refreshAcpQuota();
      if (!isCurrent()) return;
      quota = response.quota;
      syncQuotaCooldown(response.quota.cooldownRemainingSec);
      // 刷新额度同时带回当前登录账号：与状态栏额度胶囊 tooltip 保持同步。
      // #8 / W8 U-10：同样按「本次响应」重新判定，绝不残留上一轮已登录态。
      const previousLabel = accountLabel;
      const previousAuthenticated = authenticated;
      accountLabel = response.accountLabel || '';
      authenticated = resolveAuthStatusAuthenticated(response);
      authState = resolveResponseAuthState(response, authenticated);
      if (previousLabel !== accountLabel || previousAuthenticated !== authenticated) {
        emitAccountChange(false);
      }
      syncAccountCooldown(response.accountCooldownRemainingSec);
      // 服务端明确拦截（或成功但未下发剩余秒数）时，本地都要落到 30 秒兜底，
      // 保证冷却期内再点绝不发请求。
      if (response.cooldown || response.ok) {
        if (remainingCooldownSec() <= 0) {
          syncQuotaCooldown(CONSOLE_QUOTA_REFRESH_COOLDOWN_SEC);
        }
      }
      options.onQuotaRefreshed?.({ ...response, accountLabel, authenticated });
      if (!response.ok) {
        toast(response.quota?.error
          ? formatOfficialQuotaErrorText(response.quota.error)
          : CONSOLE_QUOTA_REFRESH_FAILED_TEXT);
      } else if (response.cooldown) {
        // 本地未记录冷却但服务端拦截：同步本地截止时间并给出同一条短提示。
        showQuotaCooldownHint();
      }
    } catch {
      // 不再完全静默：网络异常 / 服务端 5xx 也要给出可读反馈，
      // 否则人类只会看到按钮转一圈又恢复，误以为「额度就是这么低」。
      if (isCurrent()) toast(CONSOLE_QUOTA_REFRESH_FAILED_TEXT);
    } finally {
      if (reqQuotaToken === quotaRefreshToken) {
        quotaBusy = false;
        if (!disposed) render();
      }
    }
  };

  /* ---------------- 账号与网页登录（纯按需，绝不轮询） ---------------- */

  /** 服务端文案可读性过滤：只接受含中文的人类可读文案，英文机器码一律本地兜底。 */
  const readableAuthMessage = (raw: string): string => {
    const text = String(raw ?? '').trim();
    return /[\u4e00-\u9fa5]/.test(text) ? text : '';
  };

  /** 登录链接安全校验：必须严格以 Google 账号域名开头且不含空白字符。 */
  const isSafeAuthUrl = (url: string | null | undefined): boolean => {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed.startsWith('https://accounts.google.com/')) return false;
    return !/[\s\u0000-\u001f]/.test(trimmed);
  };

  /**
   * 账号展示文案（#8：严格三态，两处展示共用）。
   *
   * 1. 有真实邮箱 → 直接展示邮箱；
   * 2. 无邮箱但已确认登录 → 「已登录（未读到邮箱）」；
   * 3. 其余（真正未登录）→ 「未登录」。
   */
  const accountDisplayText = (): string => {
    if (accountLabel) return accountLabel;
    if (authenticated) return CONSOLE_ACCOUNT_SIGNED_IN_UNNAMED_TEXT;
    if (authState === 'unknown') return CONSOLE_ACCOUNT_UNKNOWN_TEXT;
    return CONSOLE_ACCOUNT_EMPTY_TEXT;
  };

  /**
   * 通知外部（状态栏额度胶囊 tooltip）同步账号与额度。
   *
   * `withQuota === false` 时只同步账号名，避免把控制台里较旧的额度快照
   * 反向覆盖状态栏刚刷新到的新值。
   */
  const emitAccountChange = (
    withQuota = true,
    reason?: 'login' | 'reconnect' | 'refresh' | 'logout',
  ): void => {
    const callback = options.onAccountLabelChange;
    if (typeof callback === 'function') {
      try {
        callback({
          accountLabel,
          authenticated,
          ...(reason ? { reason } : {}),
          ...(reason === 'logout'
            ? { quota: null }
            : withQuota && quota
              ? { quota }
              : {}),
        });
      } catch {
        // 回调异常绝不影响弹窗自身渲染。
      }
    }
    if (reason === 'logout' && typeof options.onAuthLogout === 'function') {
      try {
        options.onAuthLogout();
      } catch {
        // 回调异常绝不影响弹窗自身渲染。
      }
    }
  };

  /** 清理「退出登录」5 秒原地二次确认状态与定时器。 */
  const clearLogoutArm = (): void => {
    logoutArmedUntil = 0;
    logoutTargetNodeId = '';
    if (logoutConfirmTimer !== null) {
      clearTimeout(logoutConfirmTimer);
      logoutConfirmTimer = null;
    }
  };

  const resetNodeLogin = (): void => {
    authUiGeneration += 1;
    ++authStatusLoadToken;
    accountRefreshToken++;
    authStartToken++;
    authSubmitToken++;
    authReconnectToken++;
    authLogoutToken++;
    quotaRefreshToken++;
    accountRefreshing = false;
    authStarting = false;
    authSubmitting = false;
    authReconnecting = false;
    authLoggingOut = false;
    quotaBusy = false;
    cooldownUntil = 0;
    hideCooldownHints('quota');
    hideCooldownHints('account');
    quota = null;
    clearLogoutArm();
    authCodeDraft = '';
    if (authCodeNode) authCodeNode.value = '';
    authStatus = createEmptyAcpAuthStatus();
    authNotice = null;
    accountCooldownUntil = 0;
    accountLabel = '';
    authenticated = false;
    authState = 'unauthenticated';
  };

  /**
   * 吸收服务端登录状态（只采纳确实下发过的字段，绝不用占位覆盖真实邮箱）。
   *
   * 关键规则（#8 / W8 U-10 回归）：服务端 `accountLabel` 为空串时，`authenticated`
   * **必须按本次响应重新判定**，绝不允许上一轮的 `true`（例如切号前的真实邮箱）
   * 泄漏到本轮未登录响应上：
   * 1. 显式收到 `authenticated: true` → 设为 `true`（渲染「已登录（未读到邮箱）」）；
   * 2. 显式收到 `authenticated: false` → 设为 `false`（渲染「未登录」）；
   * 3. 收到 `authenticated === undefined` 时，只有仍在「登录进行中」或本轮额度确实可用
   *    （`quota.available === true`）才算已登录；否则一律复位为 `false`。
   *
   * 同时兼容 `state === 'success'`：登录流程刚成功时后端可能还没探测到邮箱，
   * 此时 `authenticated === undefined` 也必须视为已登录。
   */
  const applyAuthStatus = (status: AcpAuthStatusResponse | null): void => {
    if (!status || status.stale) return;
    const incomingId = status.activeNodeId?.trim();
    if (incomingId && activeNodeId && incomingId !== activeNodeId) resetNodeLogin();
    authStatus = status;
    applyAgyFlags(status);
    // 真实邮箱优先：拿到非空邮箱就重置内存账号展示值。
    if (status.accountLabel) accountLabel = status.accountLabel;
    else accountLabel = '';
    authenticated = resolveAuthStatusAuthenticated(status);
    authState = resolveResponseAuthState(status, authenticated);
    if (status.quota) quota = status.quota;
    if (typeof status.activeNodeId === 'string' && status.activeNodeId.trim()) {
      const previous = usageIdentity();
      activeNodeId = status.activeNodeId.trim();
      syncNodeContext(previous);
    }
    if (typeof status.activeNodeName === 'string' && status.activeNodeName.trim()) {
      activeNodeName = status.activeNodeName.trim();
    }
    if (status.activeNodeType === 'local' || status.activeNodeType === 'remote') {
      activeNodeType = status.activeNodeType;
    }
    if (typeof status.remoteNodeCount === 'number' && Number.isFinite(status.remoteNodeCount)) {
      remoteNodeCountHint = Math.max(0, Math.trunc(status.remoteNodeCount));
    }
    if (typeof status.localAgyAvailable === 'boolean') {
      localNodeAvailable = localNode && status.localAgyAvailable;
    }
    if (typeof status.noAvailableNodes === 'boolean') {
      noAvailableNodes = status.noAvailableNodes;
    }
    if (status.errorType === 'multi_user_unsupported') {
      multiUserUnsupported = true;
    } else if (status.ok === true) {
      multiUserUnsupported = false;
    }
    if (activeNodeType === 'local') localAccountEmail = accountLabel;
    else {
      const node = remoteNodes.find(item => item.id === activeNodeId);
      if (node && status.ok) {
        if (accountLabel) node.lastKnownEmail = accountLabel;
        else if (status.authenticated === false || status.state === 'success') delete node.lastKnownEmail;
      }
    }
    syncAccountCooldown(status.accountCooldownRemainingSec);
  };

  /** 是否为「登录进行中」状态（决定主按钮禁用与向导展开）。 */
  const isAuthRunning = (): boolean =>
    authStarting ||
    authStatus.state === 'starting' ||
    authStatus.state === 'waiting_code' ||
    authStatus.state === 'exchanging';

  /* ---------------- 账号手动刷新（30 秒本地冷却，绝不后台轮询） ---------------- */

  /**
   * 把服务端下发的冷却秒数落到本地截止时间戳。
   *
   * 红线：只在服务端确实下发正数时**延长**本地冷却，绝不因为一次
   * 0 冷却的投影把人类刚点出来的 30 秒保护期提前解除。
   */
  const syncAccountCooldown = (seconds: unknown): void => {
    const sec = Math.max(0, Math.trunc(Number(seconds) || 0));
    if (sec <= 0) return;
    accountCooldownUntil = Math.max(accountCooldownUntil, now() + sec * 1000);
  };

  /** 账号手动刷新剩余冷却秒数（点击时实时判定，绝不常驻读秒 / 绝不发请求）。 */
  const remainingAccountCooldownSec = (): number =>
    Math.max(0, Math.ceil((accountCooldownUntil - now()) / 1000));

  /**
   * 账号刷新请求在途时旋转，禁用状态与额度刷新共用互斥判断。
   *
   * 红线：冷却期内按钮保持可点（`disabled = false`）、tooltip 恒为默认文案，
   * 绝不常驻 `冷却中 (XXs)` 字样，也绝不挂任何每秒重绘的定时器。
   */
  const paintAccountBusy = (): void => {
    const spinning = accountRefreshing;
    for (const button of accountRefreshButtons) {
      button.disabled = isRefreshBlocked();
      button.dataset.spinning = spinning ? 'true' : 'false';
      button.classList.toggle('is-spinning', spinning);
      // 静态图标只补一次，绝不每次重绘都重建节点打断旋转动画。
      if (button.children.length === 0) button.append(buildAccountRefreshGlyph());
      button.title = spinning
        ? CONSOLE_ACCOUNT_REFRESHING_TOOLTIP
        : CONSOLE_ACCOUNT_REFRESH_TOOLTIP;
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-busy', spinning ? 'true' : 'false');
    }
  };

  /** 手动刷新一次当前登录账号（单次请求 + 30 秒本地冷却）。 */
  const refreshAccount = async (): Promise<void> => {
    if (disposed || isRefreshBlocked()) return;
    // 红线：冷却期内点击一律前端拦截，绝不发起任何网络请求，只短时提示一次。
    if (remainingAccountCooldownSec() > 0) {
      showAccountCooldownHint();
      return;
    }
    if (!client) {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    const reqGen = authUiGeneration;
    const reqNodeId = activeNodeId;
    ++authStatusLoadToken;
    const token = ++accountRefreshToken;
    accountRefreshing = true;
    render();
    let failure = '';
    try {
      const result = await client.refreshAcpAccount();
      if (disposed || token !== accountRefreshToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
      if (result.ok === true) {
        applyAuthStatus(result);
      }
      if (result.ok !== true) {
        failure = readableAuthMessage(result.message) || CONSOLE_ACCOUNT_REFRESH_FAILED_TEXT;
      } else if (typeof result.message === 'string' && result.message.includes('冷却')) {
        // 本地未记录冷却但服务端拦截：同步本地冷却并统一走 30 秒短提示，不误报「已刷新」。
        showAccountCooldownHint();
      } else {
        // #7：引导页 / 超时下服务端会回「未能读取官方横幅邮箱，已保留当前账号显示。」
        // 这类脱敏提示——必须如实展示，绝不用「已刷新」把真实原因盖掉。
        const notice = readableAuthMessage(String(result.message ?? ''));
        const keptLabelNotice =
          notice === CONSOLE_ACCOUNT_KEPT_LABEL_NOTICE ||
          notice === CONSOLE_ACCOUNT_UNREAD_NOTICE ||
          notice === CONSOLE_ACCOUNT_ONBOARDING_NO_EMAIL_NOTICE;
        authNotice = {
          tone: keptLabelNotice ? 'error' : 'ok',
          text: keptLabelNotice ? notice : CONSOLE_ACCOUNT_REFRESH_DONE_TEXT,
        };
        if (keptLabelNotice) toast(notice);
      }
    } catch {
      failure = CONSOLE_ACCOUNT_REFRESH_FAILED_TEXT;
    } finally {
      if (token === accountRefreshToken) {
        accountRefreshing = false;
        if (!disposed && reqGen !== authUiGeneration) render();
      }
    }
    if (disposed || token !== accountRefreshToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
    // 服务端没有下发冷却时也按 30 秒起步，绝不允许连点轰炸后端。
    if (remainingAccountCooldownSec() <= 0) {
      syncAccountCooldown(CONSOLE_ACCOUNT_REFRESH_COOLDOWN_SEC);
    }
    if (failure) {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    }
    emitAccountChange(true, 'refresh');
    render();
  };

  /**
   * 写入剪贴板（不可用 / 被拒绝时返回 false，由调用方给出手动复制提示）。
   *
   * 红线：局域网非 HTTPS（`http://192.168.x.x:8000`）下 navigator.clipboard 恒为空，
   * 此处必须复用共享模块在**同步栈内**降级到 `execCommand('copy')`，
   * 否则浏览器会判定 user activation 已耗尽而静默失败。
   */
  const copyToClipboard = (text: string): Promise<boolean> =>
    beginCopyText(text, doc).result;

  /** 复制登录链接（降级为手动复制提示，绝不弹原生对话框）。 */
  const copyAuthLink = async (): Promise<void> => {
    const url = authStatus.authUrl;
    if (!isSafeAuthUrl(url)) {
      toast(CONSOLE_AUTH_EXPIRED_TEXT);
      return;
    }
    const copied = await copyToClipboard(String(url));
    if (disposed) return;
    toast(copied ? CONSOLE_AUTH_COPIED_TEXT : CONSOLE_AUTH_COPY_FALLBACK_TEXT);
  };

  /** 发起网页登录（单次请求，成功后展开紧凑登录向导；中途取消绝不破坏原有登录态）。 */
  const startWebLogin = async (): Promise<void> => {
    if (disposed || isAuthActionPending()) return;
    if (!client) {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    clearLogoutArm();
    const reqGen = beginAuthAction();
    const reqNodeId = activeNodeId;
    const token = ++authStartToken;
    authStarting = true;
    authNotice = null;
    render();
    let failure = '';
    try {
      const result = await client.startAcpWebLogin(reqNodeId || undefined);
      if (disposed || token !== authStartToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
      if (result.ok === true) {
        applyAuthStatus(result);
        if (!isSafeAuthUrl(result.authUrl)) {
          failure = CONSOLE_AUTH_EXPIRED_TEXT;
        }
      } else {
        // 发起失败（如网络波动 / 命令报错）绝不抹除已有的已登录展示，仅复位向导状态。
        authStatus = { ...authStatus, ok: false, state: 'error', authUrl: null, busy: false };
        failure = readableAuthMessage(result.message) || CONSOLE_AUTH_FAILED_TEXT;
      }
    } catch {
      failure = CONSOLE_AUTH_FAILED_TEXT;
    } finally {
      if (token === authStartToken) {
        authStarting = false;
        if (!disposed && reqGen !== authUiGeneration) render();
      }
    }
    if (disposed || token !== authStartToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
    if (failure) {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    } else {
      authNotice = null;
    }
    render();
  };

  /** 取消进行中的网页登录。 */
  const cancelWebLogin = async (): Promise<void> => {
    if (disposed || isAuthActionPending()) return;
    if (!client) return;
    const reqGen = beginAuthAction();
    const reqNodeId = activeNodeId;
    const token = ++authStartToken;
    authStarting = true;
    render();
    let failure = '';
    try {
      const result = await client.cancelAcpWebLogin(reqNodeId || undefined);
      if (disposed || token !== authStartToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
      if (result.ok === true) {
        applyAuthStatus(result);
      } else {
        failure = readableAuthMessage(result.message) || '取消网页登录失败，请稍后重试';
      }
    } catch {
      failure = '取消网页登录失败，请稍后重试';
    } finally {
      if (token === authStartToken) {
        authStarting = false;
        if (!disposed && reqGen !== authUiGeneration) render();
      }
    }
    if (disposed || token !== authStartToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
    authCodeDraft = '';
    if (authCodeNode) authCodeNode.value = '';
    authNotice = failure
      ? { tone: 'error', text: failure }
      : { tone: 'ok', text: CONSOLE_AUTH_CANCELLED_TEXT };
    if (failure) toast(failure);
    render();
  };

  /** 提交授权码（成功后清空输入框、更新账号与额度、通知状态栏）。 */
  const submitWebLogin = async (): Promise<void> => {
    if (disposed || isAuthActionPending()) return;
    const code = String(authCodeDraft ?? '').trim();
    if (!code) {
      authNotice = { tone: 'error', text: CONSOLE_AUTH_CODE_REQUIRED_TEXT };
      render();
      return;
    }
    if (!client) {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    clearLogoutArm();
    const reqGen = beginAuthAction();
    const reqNodeId = activeNodeId;
    authCodeDraft = '';
    if (authCodeNode) authCodeNode.value = '';
    const token = ++authSubmitToken;
    authSubmitting = true;
    authNotice = null;
    render();
    let failure = '';
    let succeeded = false;
    try {
      const result = await client.submitAcpWebLogin(code, reqNodeId || undefined);
      if (disposed || token !== authSubmitToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
      if (result.errorType === 'auth_busy') {
        failure = '正在生成中，请在生成结束后重试。';
      } else if (result.ok !== true || result.state !== 'success' ||
        (activeNodeType === 'remote' && !resolveAuthStatusAuthenticated(result))) {
        // 失败时绝不静默清空旧账号，仅按服务端返回更新向导状态与提示。
        if (result.state === 'error' || result.state === 'idle') {
          authStatus = { ...authStatus, ok: false, state: result.state, authUrl: null, busy: false };
        }
        failure = activeNodeType === 'remote' && result.ok
          ? '远端节点未确认登录，请重新登录。'
          : readableAuthMessage(result.message) || CONSOLE_AUTH_FAILED_TEXT;
      } else {
        applyAuthStatus(result);
        succeeded = true;
      }
    } catch {
      failure = CONSOLE_AUTH_FAILED_TEXT;
    } finally {
      if (token === authSubmitToken) {
        authSubmitting = false;
        if (!disposed && reqGen !== authUiGeneration) render();
      }
    }
    if (disposed || token !== authSubmitToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
    if (succeeded) {
      authCodeDraft = '';
      if (authCodeNode) authCodeNode.value = '';
      if (activeNodeType === 'remote') {
        quota = null;
        nodeTestResults.delete(activeNodeId);
      }
      authNotice = {
        tone: 'ok',
        text: activeNodeType === 'remote' ? '远端节点登录成功。' : CONSOLE_AUTH_SUCCESS_TEXT,
      };
      emitAccountChange(true, 'login');
    } else {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    }
    render();
  };

  /** 重载 ACP（桌面端在 Antigravity 客户端切号后零重启重载并刷新额度）。 */
  const reconnectAcp = async (): Promise<void> => {
    if (disposed || isAuthActionPending()) return;
    if (!client) {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    clearLogoutArm();
    const reqGen = beginAuthAction();
    const reqNodeId = activeNodeId;
    const token = ++authReconnectToken;
    authReconnecting = true;
    authNotice = null;
    render();
    let failure = '';
    try {
      const result = await client.reconnectAcpAuth();
      if (disposed || token !== authReconnectToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
      if (result.ok === true) {
        applyAuthStatus(result);
      } else {
        failure = readableAuthMessage(result.message) || '重载 ACP 失败，请稍后重试';
      }
    } catch {
      failure = '重载 ACP 失败，请稍后重试';
    } finally {
      if (token === authReconnectToken) {
        authReconnecting = false;
        if (!disposed && reqGen !== authUiGeneration) render();
      }
    }
    if (disposed || token !== authReconnectToken || reqGen !== authUiGeneration || reqNodeId !== activeNodeId) return;
    if (failure) {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    } else {
      authNotice = { tone: 'ok', text: CONSOLE_AUTH_RECONNECT_OK_TEXT };
      emitAccountChange(true, 'reconnect');
    }
    render();
  };

  /** 点击「退出登录」（5 秒原地二次确认 + 节点身份锁定，绝不弹 window.confirm）。 */
  const onLogoutClick = (): void => {
    if (disposed || isAuthActionPending()) return;
    if (!authenticated) return;
    const current = now();
    if (logoutArmedUntil > current && logoutTargetNodeId === activeNodeId) {
      const targetNodeId = logoutTargetNodeId;
      clearLogoutArm();
      void executeLogout(targetNodeId);
      return;
    }
    clearLogoutArm();
    logoutTargetNodeId = activeNodeId;
    logoutArmedUntil = current + CONSOLE_AUTH_LOGOUT_CONFIRM_MS;
    logoutConfirmTimer = setTimeout(() => {
      clearLogoutArm();
      if (!disposed && opened) render();
    }, CONSOLE_AUTH_LOGOUT_CONFIRM_MS);
    render();
  };

  /** 执行显式退出登录（仅在确认成功时清空前端账号、额度与浏览器模型缓存）。 */
  const executeLogout = async (targetNodeId: string): Promise<void> => {
    if (disposed || isAuthActionPending()) return;
    if (!client || typeof client.logoutAcpAuth !== 'function') {
      toast(CONSOLE_AUTH_NO_CLIENT_TEXT);
      return;
    }
    const reqGen = beginAuthAction();
    const token = ++authLogoutToken;
    authLoggingOut = true;
    authNotice = null;
    render();
    let failure = '';
    let succeeded = false;
    try {
      const result = await client.logoutAcpAuth(targetNodeId);
      if (disposed || token !== authLogoutToken || reqGen !== authUiGeneration || targetNodeId !== activeNodeId) return;
      if (result.ok === true) {
        succeeded = true;
        authCodeDraft = '';
        if (authCodeNode) authCodeNode.value = '';
        quota = null;
        accountCooldownUntil = 0;
        applyAuthStatus({
          ...result,
          accountLabel: '',
          authenticated: false,
          authUrl: null,
          state: 'idle',
        });
        if (activeNodeType === 'remote') {
          nodeTestResults.delete(activeNodeId);
        }
      } else {
        failure = readableAuthMessage(result.message) || CONSOLE_AUTH_LOGOUT_FAILED_TEXT;
      }
    } catch {
      failure = CONSOLE_AUTH_LOGOUT_FAILED_TEXT;
    } finally {
      if (token === authLogoutToken) {
        authLoggingOut = false;
        if (!disposed && reqGen !== authUiGeneration) render();
      }
    }
    if (disposed || token !== authLogoutToken || reqGen !== authUiGeneration || targetNodeId !== activeNodeId) return;
    if (succeeded) {
      authNotice = { tone: 'ok', text: CONSOLE_AUTH_LOGOUT_OK_TEXT };
      emitAccountChange(true, 'logout');
    } else {
      authNotice = { tone: 'error', text: failure };
      toast(failure);
    }
    render();
  };

  /** 从额度卡片一键跳到控制中心的「账号登录」卡片（并把它滚进可视区）。 */
  const jumpToAuthCard = (): void => {
    authNotice = null;
    if (activeTab === 'control') {
      render();
    } else {
      activeTab = 'control';
      rememberTab('control');
      render({ resetScroll: true });
    }
    focusAuthCard();
  };

  /** 把「账号登录」卡片滚动到控制台可视区内（真实 DOM 下才生效）。 */
  function focusAuthCard(): void {
    const node = authCardNode as unknown as {
      scrollIntoView?: (options?: { block?: string; behavior?: string }) => void;
      offsetTop?: number;
    } | null;
    if (!node) return;
    try {
      if (typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
      }
    } catch {
      // 老 WebView 不支持参数对象：静默回落为不滚动。
    }
  }

  /** 账号手动刷新图标（纯内联圆形循环箭头 SVG，静态常量，绝不含任何动态文案）。 */
  const buildAccountRefreshGlyph = (): HTMLElement => {
    const svgNs = 'http://www.w3.org/2000/svg';
    const glyph = (
      typeof doc.createElementNS === 'function'
        ? doc.createElementNS(svgNs, 'svg')
        : doc.createElement('svg')
    ) as unknown as HTMLElement;
    glyph.setAttribute('width', '14');
    glyph.setAttribute('height', '14');
    glyph.setAttribute('viewBox', '0 0 24 24');
    glyph.setAttribute('fill', 'none');
    glyph.setAttribute('stroke', 'currentColor');
    glyph.setAttribute('stroke-width', '2');
    glyph.setAttribute('stroke-linecap', 'round');
    glyph.setAttribute('stroke-linejoin', 'round');
    glyph.setAttribute('aria-hidden', 'true');
    setMarkup(glyph, CONSOLE_ACCOUNT_REFRESH_GLYPH);
    return glyph;
  };

  /** 账号信息行：真实邮箱 + 一枚小巧的圆形刷新图标按钮（30 秒冷却）。 */
  const buildAccountRow = (): HTMLElement => {
    const row = createNode(doc, 'div', 'agy-console-account-row');
    const text = createNode(
      doc,
      'span',
      'agy-console-account-label',
      CONSOLE_ACCOUNT_LABEL_PREFIX + accountDisplayText(),
    );
    text.dataset.agyAccount = 'true';
    // 三态标记：有真实邮箱 / 已登录但未读到邮箱 / 真正未登录（样式与断言共用）。
    text.dataset.agyAccountState = accountLabel
      ? 'named'
      : authenticated
        ? 'signed-in-unnamed'
        : authState === 'unknown'
          ? 'unknown'
          : 'signed-out';
    text.title = CONSOLE_ACCOUNT_LABEL_PREFIX + accountDisplayText();

    const refresh = createButton(doc, 'agy-console-account-refresh', '');
    refresh.dataset.agyAction = CONSOLE_ACCOUNT_REFRESH_ACTION;
    refresh.setAttribute('aria-label', CONSOLE_ACCOUNT_REFRESH_TOOLTIP);
    refresh.title = CONSOLE_ACCOUNT_REFRESH_TOOLTIP;
    refresh.append(buildAccountRefreshGlyph());
    refresh.addEventListener('click', () => {
      void refreshAccount();
    });
    accountRefreshButtons.push(refresh);

    // 冷却期内重复点击才出现的一枚轻提示：隐藏态不占任何纵向空间。
    const hint = createNode(doc, 'span', 'agy-console-cooldown-hint agy-hidden');
    hint.setAttribute('data-agy-cooldown-hint', 'account');
    hint.hidden = true;
    hint.setAttribute('role', 'status');
    hint.setAttribute('aria-live', 'polite');
    accountCooldownHints.push(hint);

    row.append(text, refresh, hint);
    return row;
  };

  /** 紧凑登录向导：一行入口 + 一行输入与提交，绝不出现任何步骤说明长句。 */
  const buildAuthWizard = (): HTMLElement => {
    const wizard = createNode(doc, 'div', 'agy-console-auth-wizard');
    const safeUrl = isSafeAuthUrl(authStatus.authUrl) ? String(authStatus.authUrl).trim() : '';

    const entryActions = createNode(doc, 'div', 'agy-console-auth-actions');
    if (safeUrl) {
      const link = createNode(
        doc,
        'a',
        'agy-console-btn is-primary agy-console-auth-link',
        CONSOLE_AUTH_OPEN_LINK_TEXT,
      );
      link.id = CONSOLE_AUTH_LINK_ID;
      link.setAttribute('href', safeUrl);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      link.setAttribute('role', 'button');
      entryActions.append(link);
    } else {
      entryActions.append(
        createNode(doc, 'span', 'agy-console-hint', CONSOLE_AUTH_EXPIRED_TEXT),
      );
    }
    const copy = createButton(doc, 'agy-console-btn', CONSOLE_AUTH_COPY_LINK_TEXT);
    copy.dataset.agyAction = 'auth-copy-link';
    copy.disabled = !safeUrl;
    copy.addEventListener('click', () => {
      void copyAuthLink();
    });
    entryActions.append(copy);

    // 极端环境兜底：即使浏览器把一切自动复制（Clipboard API 与 execCommand 全部）
    // 都禁用了，人类也必须能真正选中并手动复制这条授权链接。
    // 只读文本框 + 点击 / 聚焦自动全选，移动端长按即可复制。
    const urlInput = createNode(
      doc,
      'input',
      'agy-console-auth-url-input',
    );
    urlInput.id = CONSOLE_AUTH_URL_INPUT_ID;
    urlInput.type = 'text';
    urlInput.readOnly = true;
    urlInput.value = safeUrl;
    urlInput.setAttribute('readonly', 'readonly');
    urlInput.setAttribute('aria-label', CONSOLE_AUTH_URL_INPUT_ARIA_LABEL);
    urlInput.setAttribute('autocomplete', 'off');
    urlInput.setAttribute('spellcheck', 'false');
    urlInput.title = safeUrl || CONSOLE_AUTH_URL_INPUT_ARIA_LABEL;
    const selectUrl = (): void => {
      try {
        urlInput.focus({ preventScroll: true });
      } catch {
        // 老 WebView 不支持参数对象：忽略，focus 本身仍会生效。
      }
      try {
        urlInput.select();
      } catch {
        // 极老内核没有 select()：用户仍可手动长按选中。
      }
    };
    urlInput.addEventListener('click', selectUrl);
    urlInput.addEventListener('focus', selectUrl);

    const code = createNode(doc, 'input', 'agy-console-auth-input');
    code.id = CONSOLE_AUTH_CODE_INPUT_ID;
    code.type = 'text';
    code.setAttribute('autocomplete', 'off');
    code.setAttribute('placeholder', CONSOLE_AUTH_CODE_PLACEHOLDER);
    code.setAttribute('aria-label', CONSOLE_AUTH_CODE_PLACEHOLDER);
    code.value = authCodeDraft;
    code.disabled = isAuthActionPending();
    authCodeNode = code;
    code.addEventListener('input', () => {
      authCodeDraft = String(code.value ?? '');
    });

    const submitActions = createNode(doc, 'div', 'agy-console-auth-actions');
    const submit = createButton(
      doc,
      'agy-console-btn is-primary agy-console-auth-submit',
      authSubmitting ? CONSOLE_AUTH_SUBMIT_BUSY_TEXT : CONSOLE_AUTH_SUBMIT_TEXT,
    );
    submit.dataset.agyAction = 'auth-submit';
    submit.disabled = isAuthActionPending();
    submit.addEventListener('click', () => {
      void submitWebLogin();
    });

    const cancel = createButton(doc, 'agy-console-btn', CONSOLE_AUTH_CANCEL_TEXT);
    cancel.dataset.agyAction = 'auth-cancel';
    cancel.disabled = isAuthActionPending();
    cancel.addEventListener('click', () => {
      void cancelWebLogin();
    });
    submitActions.append(submit, cancel);

    // 链接行 / 只读 URL 框 / 授权码输入 / 提交行：零步骤说明，纵向紧凑排布。
    if (safeUrl) wizard.append(entryActions, urlInput, code, submitActions);
    else wizard.append(entryActions, code, submitActions);
    return wizard;
  };

  /** 卡片内的状态提示（成功绿 / 失败红）。 */
  const buildAuthNotice = (): HTMLElement | null => {
    if (!authNotice) return null;
    const node = createNode(
      doc,
      'p',
      authNotice.tone === 'ok' ? 'agy-console-ok' : 'agy-console-error',
      authNotice.text,
    );
    node.dataset.tone = authNotice.tone;
    node.setAttribute('role', authNotice.tone === 'ok' ? 'status' : 'alert');
    return node;
  };

  /** 控制中心「账号登录」卡片（零长说明、零步骤句，输入区只保留授权码一项）。 */
  const formatReadinessReason = (reason: string): string => {
    switch (reason) {
      case 'storageWritable':
      case 'storage_unwritable': return '数据目录不可写（请检查目录权限或挂载卷）';
      case 'secretReady':
      case 'secret_missing': return '访问密钥尚未就绪（请检查环境变量或持久化目录权限）';
      case 'secretPersisted':
      case 'secret_unpersisted': return '访问密钥未能持久化写入磁盘';
      case 'stSecretsReady':
      case 'st_secrets_unreadable': return '未能读取酒馆密钥存储状态';
      case 'v1Ready':
      case 'v1_not_ready': return '本地 OpenAI 兼容接口（/v1）尚未就绪';
      case 'registryReady':
      case 'registry_not_ready': return '远端节点注册表初始化失败';
      case 'acpReady':
      case 'acp_not_ready': return '本地 ACP 引擎不可用';
      case 'noAvailableNodes':
      case 'no_available_nodes': return '暂无可用运行节点';
      default: return '运行组件异常（' + reason + '）';
    }
  };

  const renderDiagnosticBanners = (): HTMLElement[] => {
    const banners: HTMLElement[] = [];
    if (multiUserUnsupported) {
      const box = createNode(
        doc,
        'div',
        'agy-console-diagnostic-banner is-error',
        CONSOLE_MULTI_USER_UNSUPPORTED_TEXT,
      );
      box.setAttribute('role', 'alert');
      box.dataset.agyDiagnosticBanner = 'multi-user-unsupported';
      banners.push(box);
    }
    if (readiness && readiness.status === 'degraded') {
      const reasonsText =
        readiness.reasons.length > 0
          ? readiness.reasons.map(formatReadinessReason).join('；')
          : '请检查服务端数据目录权限与运行配置后重试。';
      const box = createNode(doc, 'div', 'agy-console-diagnostic-banner is-warn');
      box.setAttribute('role', 'status');
      box.dataset.agyDiagnosticBanner = 'readiness-degraded';
      box.append(
        createNode(doc, 'strong', 'agy-console-diagnostic-title', CONSOLE_READINESS_DEGRADED_TITLE),
        createNode(doc, 'p', 'agy-console-diagnostic-text', reasonsText),
      );
      banners.push(box);
    }
    return banners;
  };

  const openAdvancedNodesView = (): void => {
    if (disposed) return;
    controlSubView = 'advanced';
    advancedGroup = 'nodes';
    clearLogoutArm();
    clearUpgradeArm();
    clearNodeRestartArm();
    if (localNode && !statusLoaded && client?.getSystemUpdateStatus) void runUpdateAction(LOCAL_NODE_ID, 'status');
    nodesNotice = null;
    render({ resetScroll: true });
    if (!nodesLoaded) void loadNodes();
  };

  const renderAuthCard = (): HTMLElement => {
    const card = createNode(doc, 'section', 'agy-console-card agy-console-auth-card');
    card.dataset.agyAuthCardRoot = 'true';
    authCardNode = card;
    const hasRemoteNodes = remoteNodes.length > 0 || remoteNodeCountHint > 0;
    const isZeroNodeState =
      !(remoteNodes.length > 0 || activeNodeAvailable === true || localNodeAvailable === true) &&
      (noAvailableNodes || (!localNodeAvailable && !hasRemoteNodes));
    const isUnselectedRemoteState =
      !isZeroNodeState && (!activeNodeId || !activeNodeAvailable);
    const activeTestResult = activeNodeId ? nodeTestResults.get(activeNodeId) : undefined;
    const isRemoteUnreachableState =
      !isZeroNodeState &&
      !isUnselectedRemoteState &&
      activeNodeType === 'remote' &&
      Boolean(
        (activeTestResult && (!activeTestResult.ok || !activeTestResult.reachable)) ||
          (authStatus.ok === false &&
            typeof authStatus.message === 'string' &&
            /无法连接|不可达|unreachable|timeout|连接失败/i.test(authStatus.message)),
      );
    const endpoint = remoteNodes.find(item => item.id === activeNodeId)?.endpoint;
    const loginBlocked = activeNodeType === 'remote' && (endpoint
      ? !allowsRemoteWebLogin(endpoint)
      : authStatus.authMode !== 'remote_web');
    const reconnectBlocked = options.capabilities?.reconnectRequiresWebLogin === true && loginBlocked;
    const availableNodeCount = (localNodeAvailable ? 1 : 0) + remoteNodes.length;
    const header = createNode(
      doc,
      'div',
      hasRemoteNodes
        ? 'agy-console-card-head agy-console-card-head-between'
        : 'agy-console-card-head',
    );
    header.append(
      createNode(doc, 'span', 'agy-console-card-title', CONSOLE_AUTH_CARD_TITLE),
    );
    if (hasRemoteNodes && !isZeroNodeState) {
      const activePill = createNode(
        doc,
        'span',
        'agy-console-node-active-pill',
        '当前节点：' + (activeNodeName || '未选择节点'),
      );
      activePill.dataset.agyNodePill = activeNodeId;
      header.append(activePill);
    }
    const content = createNode(doc, 'div', 'agy-console-card-body agy-console-auth-body');
    content.dataset.agyAuthCard = 'true';

    const nodesBtn = createButton(
      doc,
      'agy-console-btn agy-console-nodes-open',
      '',
    );
    nodesBtn.title = '管理运行节点、服务与在线更新、引擎与兼容选项';
    nodesBtn.dataset.agyAction = 'open-nodes-settings';
    nodesBtn.append(createNode(doc, 'span', undefined, CONSOLE_NODES_OPEN_TEXT));
    if (remoteNodes.length > 0) {
      const badge = createNode(
        doc,
        'span',
        'agy-console-nodes-count-badge',
        String(availableNodeCount),
      );
      badge.dataset.agyNodesCount = String(availableNodeCount);
      nodesBtn.append(badge);
    }
    appendUpdateDot(nodesBtn, hasAnyOutdatedAgy(), knownIds().some(id => versions.get(id)?.updateAvailable));
    nodesBtn.addEventListener('click', () => {
      openAdvancedNodesView();
    });

    // 状态 1：零可用节点首屏引导卡（隐藏无目标的网页登录 / 重连 / 刷新额度 / 本地升级 agy）
    if (isZeroNodeState) {
      const onboarding = createNode(doc, 'div', 'agy-console-onboarding-card');
      onboarding.dataset.agyOnboardingCard = 'zero-node';
      onboarding.append(
        createNode(doc, 'p', 'agy-console-node-empty-guidance', CONSOLE_NODES_EMPTY_GUIDANCE),
      );
      const actions = createNode(doc, 'div', 'agy-console-card-actions');
      const addNodeBtn = createButton(
        doc,
        'agy-console-btn is-primary agy-console-onboarding-add',
        CONSOLE_NODES_ADD_TEXT,
      );
      addNodeBtn.dataset.agyAction = 'onboarding-add-node';
      addNodeBtn.addEventListener('click', () => {
        openNodeDialog('add');
      });
      actions.append(addNodeBtn, nodesBtn);
      onboarding.append(actions);
      content.append(onboarding);
      card.append(header, content);
      return card;
    }

    // 状态 2：已配置远端节点但尚未启用任何运行节点
    if (isUnselectedRemoteState) {
      const selectBox = createNode(doc, 'div', 'agy-console-onboarding-card');
      selectBox.dataset.agyOnboardingCard = 'select-node';
      selectBox.append(
        createNode(doc, 'p', 'agy-console-node-empty-guidance', CONSOLE_NODES_SELECT_GUIDANCE),
      );
      const actions = createNode(doc, 'div', 'agy-console-card-actions');
      const selectBtn = createButton(
        doc,
        'agy-console-btn is-primary',
        CONSOLE_NODES_SELECT_CTA_TEXT,
      );
      selectBtn.dataset.agyAction = 'onboarding-select-node';
      selectBtn.addEventListener('click', () => {
        openAdvancedNodesView();
      });
      actions.append(selectBtn, nodesBtn);
      selectBox.append(actions);
      content.append(selectBox);
      card.append(header, content);
      return card;
    }

    content.append(buildAccountRow());

    const actions = createNode(doc, 'div', 'agy-console-card-actions');
    const start = createButton(
      doc,
      'agy-console-btn is-primary agy-console-auth-start',
      loginBlocked
        ? CONSOLE_NODES_REMOTE_LOGIN_TEXT
        : authStarting
          ? CONSOLE_AUTH_STARTING_TEXT
          : CONSOLE_AUTH_START_TEXT,
    );
    start.dataset.agyAction = 'auth-start';
    start.disabled = loginBlocked || isAuthActionPending();
    if (loginBlocked) {
      start.title = CONSOLE_NODES_REMOTE_LOGIN_HINT;
      start.setAttribute('aria-label', CONSOLE_NODES_REMOTE_LOGIN_HINT);
    }
    start.addEventListener('click', () => {
      if (loginBlocked) return;
      void startWebLogin();
    });
    const logoutArmed =
      logoutArmedUntil > now() && logoutTargetNodeId === activeNodeId;
    const logout = createButton(
      doc,
      logoutArmed
        ? 'agy-console-btn is-danger agy-console-auth-logout'
        : 'agy-console-btn agy-console-auth-logout',
      authLoggingOut
        ? CONSOLE_AUTH_LOGOUT_BUSY_TEXT
        : logoutArmed
          ? CONSOLE_AUTH_LOGOUT_ARMED_TEXT
          : CONSOLE_AUTH_LOGOUT_TEXT,
    );
    logout.dataset.agyAction = 'auth-logout';
    logout.dataset.armed = logoutArmed ? 'true' : 'false';
    logout.disabled =
      !authenticated ||
      loginBlocked ||
      isAuthActionPending();
    if (loginBlocked) {
      logout.title = CONSOLE_NODES_REMOTE_LOGIN_HINT;
      logout.setAttribute('aria-label', CONSOLE_NODES_REMOTE_LOGIN_HINT);
    }
    logout.addEventListener('click', () => {
      onLogoutClick();
    });
    const reconnect = createButton(
      doc,
      'agy-console-btn agy-console-auth-reconnect',
      authReconnecting ? CONSOLE_AUTH_RECONNECT_BUSY_TEXT : CONSOLE_AUTH_RECONNECT_TEXT,
    );
    reconnect.dataset.agyAction = 'auth-reconnect';
    reconnect.disabled = reconnectBlocked || isAuthActionPending();
    if (reconnectBlocked) {
      reconnect.title = CONSOLE_NODES_REMOTE_LOGIN_HINT;
      reconnect.setAttribute('aria-label', CONSOLE_NODES_REMOTE_LOGIN_HINT);
    }
    reconnect.addEventListener('click', () => {
      if (reconnectBlocked) return;
      void reconnectAcp();
    });
    // #5：账号区就近再给一枚「刷新额度」——人类在这里登完 / 切完账号后，
    // 第一反应就是就地刷新额度，而不是切去「用量统计」找按钮。
    // 与额度卡片完全共用 refreshQuota / loading / 冷却 / 结果反馈。
    const quotaRefresh = createButton(
      doc,
      'agy-console-btn is-tiny agy-console-account-quota-refresh',
      quotaBusy ? CONSOLE_QUOTA_BUSY_TEXT : CONSOLE_QUOTA_REFRESH_TEXT,
    );
    quotaRefresh.dataset.agyAction = CONSOLE_ACCOUNT_QUOTA_REFRESH_ACTION;
    quotaRefresh.title = CONSOLE_ACCOUNT_QUOTA_REFRESH_TOOLTIP;
    quotaRefresh.setAttribute('aria-label', CONSOLE_ACCOUNT_QUOTA_REFRESH_TOOLTIP);
    quotaRefresh.disabled = isRefreshBlocked();
    quotaRefresh.addEventListener('click', () => {
      void refreshQuota();
    });
    accountQuotaRefreshButtons.push(quotaRefresh);

    actions.append(start, logout, reconnect, quotaRefresh, nodesBtn);
    content.append(actions);

    // 状态 3：已选远端节点但当前不可达 -> 给出错误诊断 + 重试 / 手动切换
    if (isRemoteUnreachableState) {
      const unreachableBox = createNode(doc, 'div', 'agy-console-diagnostic-banner is-error');
      unreachableBox.dataset.agyOnboardingCard = 'remote-unreachable';
      const detail =
        activeTestResult?.error ||
        authStatus.message ||
        CONSOLE_NODES_REMOTE_UNREACHABLE_TEXT;
      unreachableBox.append(
        createNode(doc, 'p', 'agy-console-diagnostic-text', detail),
      );
      const retryActions = createNode(doc, 'div', 'agy-console-card-actions');
      const retryBtn = createButton(
        doc,
        'agy-console-btn',
        nodeTestBusyIds.has(activeNodeId) ? '重试中…' : '重试',
      );
      retryBtn.dataset.agyAction = 'remote-retry';
      retryBtn.disabled = nodeTestBusyIds.has(activeNodeId);
      retryBtn.addEventListener('click', () => {
        void handleTestNodeById(activeNodeId);
        void loadAuthStatus();
      });
      const switchBtn = createButton(doc, 'agy-console-btn', '手动切换');
      switchBtn.dataset.agyAction = 'remote-switch';
      switchBtn.addEventListener('click', () => {
        openAdvancedNodesView();
      });
      retryActions.append(retryBtn, switchBtn);
      unreachableBox.append(retryActions);
      content.append(unreachableBox);
    }

    if (
      activeNodeId &&
      outdated(activeNodeId) &&
      !(activeNodeId === LOCAL_NODE_ID && (isLocalRemoteOnly() || !localNodeAvailable))
    ) {
      const repair = createNode(doc, 'div', 'agy-update-banner',
        '官方 agy CLI 版本可能已过期或与服务端不兼容，请升级后重试。');
      repair.append(upgradeButton(activeNodeId, true));
      content.append(repair);
      appendUpdateFeedback(content, activeNodeId);
    }

    if (loginBlocked) {
      const remoteHint = createNode(
        doc,
        'p',
        'agy-console-hint agy-console-remote-login-hint',
        CONSOLE_NODES_REMOTE_LOGIN_HINT,
      );
      content.append(remoteHint);
      if (!authenticated) {
        content.append(createRemoteLoginGuide());
      }
    }

    if (!loginBlocked && isAuthRunning()) content.append(buildAuthWizard());
    const notice = buildAuthNotice();
    if (notice) content.append(notice);
    card.append(header, content);
    return card;
  };

  /** 加载一次网页登录状态（打开控制台 / 切到控制中心时单次请求）。 */
  const loadAuthStatus = async (): Promise<void> => {
    if (disposed || !client || isAuthActionPending() || accountRefreshing || quotaBusy) return;
    const token = ++authStatusLoadToken;
    const reqGen = authUiGeneration;
    const reqNodeId = activeNodeId;
    try {
      const result = await client.getAcpAuthStatus();
      if (disposed || token !== authStatusLoadToken || reqGen !== authUiGeneration ||
        reqNodeId !== activeNodeId || isAuthActionPending()) return;
      if (result.stale) return;
      if (result.ok !== true && result.state === 'idle' && !result.message && !result.errorType) return;
      if (result.ok === true && authNotice?.tone === 'error') {
        authNotice = null;
      }
      const previousLabel = accountLabel;
      const previousAuthenticated = authenticated;
      applyAuthStatus(result);
      if (previousLabel !== accountLabel || previousAuthenticated !== authenticated) emitAccountChange(false);
      if (opened) render();
    } catch {
      // 请求失败保留既有状态，绝不弹错打断阅读。
    }
  };
  /* ---------------- 原地二次确认（5 秒） ---------------- */

  const scheduleConfirmTick = (): void => {
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
    if (disposed || clearArmedUntil === 0) return;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      paintConfirmButtons();
    }, 250);
  };

  const syncConfirmWindows = (): void => {
    const current = now();
    if (clearArmedUntil > 0 && current >= clearArmedUntil) clearArmedUntil = 0;
  };

  /** 只更新清空统计按钮的文案 / 禁用态，绝不重建整个 Tab（避免闪烁与丢焦点）。 */
  const paintConfirmButtons = (): void => {
    syncConfirmWindows();
    const current = now();
    if (clearButton) {
      if (clearArmedUntil > current) {
        const remain = Math.max(1, Math.ceil((clearArmedUntil - current) / 1000));
        clearButton.textContent = CONSOLE_CLEAR_USAGE_ARMED_TEXT + '(' + remain + 's)';
        clearButton.dataset.armed = 'true';
      } else {
        clearButton.textContent = CONSOLE_CLEAR_USAGE_TEXT;
        clearButton.dataset.armed = 'false';
      }
    }
    scheduleConfirmTick();
  };

  /* ---------------- 冷却短提示（零网络请求 / 零常驻倒计时） ---------------- */

  /** 额度刷新剩余冷却秒数：点击时实时判定，绝不常驻读秒。 */
  const remainingCooldownSec = (): number =>
    Math.max(0, Math.ceil((cooldownUntil - now()) / 1000));

  const clearQuotaCooldownTick = (): void => {
    if (quotaCooldownHintTimer !== null) {
      clearTimeout(quotaCooldownHintTimer);
      quotaCooldownHintTimer = null;
    }
  };

  /**
   * 控制台打开且处于额度冷却期时，用边界对齐的链式 setTimeout 逐秒更新倒计时
   * （零 setInterval、关窗 / 收边 / 销毁立刻清理，归零自动隐藏）。
   */
  const scheduleQuotaCooldownTick = (): void => {
    clearQuotaCooldownTick();
    if (disposed || !opened || docked) return;
    const remainingMs = cooldownUntil - now();
    if (remainingMs <= 0) return;
    const delay = Math.max(16, (remainingMs % 1000) || 1000);
    quotaCooldownHintTimer = setTimeout(() => {
      quotaCooldownHintTimer = null;
      if (disposed || !opened || docked) return;
      paintCooldownHints();
      if (remainingCooldownSec() > 0) scheduleQuotaCooldownTick();
    }, delay);
  };

  /**
   * 把冷却提示状态同步到当前所有已挂载的提示节点：
   * - 额度卡片：处于冷却期即实时展示剩余秒数（30秒 → 29秒 → … → 归零自动隐藏）；
   * - 账号卡片：冷却期内重复点击短暂展示 2.8 秒后隐藏。
   */
  const paintCooldownHints = (): void => {
    const current = now();
    const applyGroup = (nodes: HTMLElement[], visible: boolean, text: string): void => {
      for (const node of nodes) {
        node.textContent = visible ? text : '';
        node.hidden = !visible;
        if (visible) node.removeAttribute('hidden');
        else node.setAttribute('hidden', '');
        node.classList.toggle('agy-hidden', !visible);
      }
    };
    const quotaRemaining = remainingCooldownSec();
    applyGroup(
      quotaCooldownHints,
      quotaRemaining > 0,
      quotaRemaining > 0 ? formatQuotaCooldownHint(quotaRemaining) : '',
    );
    applyGroup(
      accountCooldownHints,
      accountCooldownHintUntil > current,
      CONSOLE_ACCOUNT_REFRESH_COOLDOWN_HINT_TEXT,
    );
  };

  /** 清理某一组冷却定时器（关闭 / dispose 走这里；额度仅停表，不抹除冷却截止时间）。 */
  const hideCooldownHints = (which: 'quota' | 'account'): void => {
    if (which === 'quota') {
      clearQuotaCooldownTick();
      paintCooldownHints();
      return;
    }
    if (accountCooldownHintTimer !== null) {
      clearTimeout(accountCooldownHintTimer);
      accountCooldownHintTimer = null;
    }
    accountCooldownHintUntil = 0;
    paintCooldownHints();
  };

  /** 展示账号冷却短提示，并在约 2.8 秒后自动隐藏（再次触发即重新计时）。 */
  const showCooldownHints = (which: 'quota' | 'account'): void => {
    if (which === 'quota') {
      paintCooldownHints();
      scheduleQuotaCooldownTick();
      return;
    }
    const until = now() + CONSOLE_COOLDOWN_HINT_MS;
    if (accountCooldownHintTimer !== null) clearTimeout(accountCooldownHintTimer);
    accountCooldownHintUntil = until;
    paintCooldownHints();
    accountCooldownHintTimer = setTimeout(() => {
      if (disposed) return;
      accountCooldownHintTimer = null;
      if (now() >= accountCooldownHintUntil) accountCooldownHintUntil = 0;
      paintCooldownHints();
    }, CONSOLE_COOLDOWN_HINT_MS);
  };

  /** 额度刷新按钮命中冷却：同步刷新剩余倒计时并确保逐秒推进，绝不发请求。 */
  const showQuotaCooldownHint = (): void => {
    showCooldownHints('quota');
  };

  /** 账号刷新命中冷却：短提示一次，绝不发请求（两处卡片同步展示）。 */
  const showAccountCooldownHint = (): void => {
    showCooldownHints('account');
  };

  /**
   * 只更新「刷新额度」按钮的加载态文案，绝不发起任何请求。
   *
   * 红线：非加载态（**包含冷却期内**）恒显示「刷新额度」且保持可点击，
   * 绝不改写为 `冷却中 XXs`，冷却只由点击时的短提示表达。
   */
  const paintQuotaButton = (): void => {
    const all: HTMLButtonElement[] = [
      ...(quotaRefreshButton ? [quotaRefreshButton] : []),
      ...quotaRefreshButtons,
      ...accountQuotaRefreshButtons,
    ];
    for (const button of all) {
      button.disabled = isRefreshBlocked();
      button.dataset.busy = quotaBusy ? 'true' : 'false';
      button.textContent = quotaBusy
        ? CONSOLE_QUOTA_BUSY_TEXT
        : CONSOLE_QUOTA_REFRESH_TEXT;
      if (accountQuotaRefreshButtons.includes(button)) {
        // #5：账号区按钮的提示词必须与账号探测小图标彻底区分，且明确「查额度」。
        button.title = quotaBusy
          ? CONSOLE_ACCOUNT_QUOTA_BUSY_TOOLTIP
          : CONSOLE_ACCOUNT_QUOTA_REFRESH_TOOLTIP;
      } else {
        button.title = quotaBusy
          ? CONSOLE_QUOTA_BUSY_TEXT
          : CONSOLE_QUOTA_REFRESH_TEXT;
      }
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-busy', quotaBusy ? 'true' : 'false');
    }
  };

  /* ---------------- Tab 1：用量统计 ---------------- */

  const renderQuotaWindowRow = (
    label: string,
    win: OfficialQuotaWindow | null,
  ): HTMLElement => {
    const row = createNode(doc, 'div', 'agy-console-quota-row');
    const name = createNode(doc, 'span', 'agy-console-quota-label', label);
    const percent = win ? Math.min(100, Math.max(0, win.remainingPercent)) : 0;
    const value = createNode(
      doc,
      'span',
      'agy-console-quota-value',
      win ? formatPercent(percent) : CONSOLE_QUOTA_NO_DATA_TEXT,
    );
    const reset = createNode(
      doc,
      'span',
      'agy-console-quota-reset',
      formatQuotaResetText(win, now()),
    );
    row.append(name, meterBar(percent, remainingTone(percent)), value, reset);
    return row;
  };

  const renderQuotaPool = (pool: OfficialQuotaPool): HTMLElement => {
    const wrapper = createNode(doc, 'div', 'agy-console-quota-pool');
    wrapper.append(
      createNode(doc, 'div', 'agy-console-quota-pool-name', pool.pool),
      renderQuotaWindowRow('5 小时剩余', pool.fiveHour),
      renderQuotaWindowRow('每周剩余', pool.weekly),
    );
    return wrapper;
  };

  const renderQuotaCard = (): HTMLElement => {
    const card = createNode(doc, 'section', 'agy-console-card agy-console-quota');
    const header = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
    const titleWrap = createNode(doc, 'div', 'agy-console-card-title-group');
    titleWrap.append(
      createNode(doc, 'span', 'agy-console-card-title', CONSOLE_QUOTA_TITLE),
    );
    const updatedText = quota?.fetchedAt ? formatQuotaUpdatedAt(quota.fetchedAt) : '';
    if (updatedText) {
      titleWrap.append(createNode(doc, 'span', 'agy-console-muted', updatedText));
    }

    // 标题行内的「刷新额度」轻巧按钮（只有加载态改写文案，冷却期绝不改字）。
    const refresh = createButton(
      doc,
      'agy-console-btn is-tiny agy-console-quota-refresh',
      quotaBusy ? CONSOLE_QUOTA_BUSY_TEXT : CONSOLE_QUOTA_REFRESH_TEXT,
    );
    refresh.dataset.agyAction = 'quota-refresh';
    refresh.disabled = isRefreshBlocked();
    refresh.title = CONSOLE_QUOTA_REFRESH_TEXT;
    refresh.addEventListener('click', () => {
      void refreshQuota();
    });
    quotaRefreshButton = refresh;
    quotaRefreshButtons.push(refresh);

    // 冷却期内重复点击才出现的一枚轻提示：隐藏态不占任何纵向空间。
    const quotaHint = createNode(doc, 'span', 'agy-console-cooldown-hint agy-hidden');
    quotaHint.setAttribute('data-agy-cooldown-hint', 'quota');
    quotaHint.hidden = true;
    quotaHint.setAttribute('role', 'status');
    quotaHint.setAttribute('aria-live', 'polite');
    quotaCooldownHints.push(quotaHint);
    titleWrap.append(quotaHint);
    header.append(titleWrap, refresh);

    const content = createNode(doc, 'div', 'agy-console-card-body');
    // 额度池列表之前：一条紧凑的「当前账号」行 + 账号刷新图标 + 换号快捷入口。
    const accountRow = buildAccountRow();
    const shortcut = createButton(
      doc,
      'agy-console-btn is-tiny',
      CONSOLE_QUOTA_AUTH_SHORTCUT_TEXT,
    );
    shortcut.dataset.agyAction = 'quota-auth-shortcut';
    shortcut.addEventListener('click', () => jumpToAuthCard());
    accountRow.append(shortcut);
    content.append(accountRow);
    const pools = quota?.pools ?? [];
    if (pools.length === 0) {
      if (quota && quota.error) {
        // #4：账号资格类错误码统一走 formatOfficialQuotaErrorText，
        // 两个新码给出可执行的清晰中文，其余既有错误码文案保持原样。
        const errText = formatOfficialQuotaErrorText(quota.error);
        content.append(createNode(doc, 'p', 'agy-console-hint', errText));
      } else {
        content.append(createNode(doc, 'p', 'agy-console-muted', '暂无数据'));
      }
    } else {
      for (const pool of pools) content.append(renderQuotaPool(pool));
    }
    card.append(header, content);
    return card;
  };

  const renderPeriodSwitcher = (): HTMLElement =>
    pillGroup<AcpUsagePeriod>(
      (Object.keys(CONSOLE_PERIOD_LABELS) as AcpUsagePeriod[]).map((value) => ({
        value,
        label: CONSOLE_PERIOD_LABELS[value],
      })),
      period,
      (value) => {
        period = normalizePeriod(value);
        void loadUsage(period);
      },
      'agy-console-pill-group agy-console-periods',
    );

  function usageScopes() {
    const fallback = !localNode && (!activeNodeId || !remoteNodes.length)
      ? USAGE_NODE_SCOPE_ALL : USAGE_NODE_SCOPE_ACTIVE;
    const valid = new Set([fallback, ...localIds, USAGE_NODE_SCOPE_ALL, ...remoteNodes.map(node => node.id)]);
    return { fallback, valid };
  }

  const buildUsageNodeScopeSelect = (): HTMLElement | null => {
    if (remoteNodes.length === 0) return null;
    const select = createNode(
      doc,
      'select',
      'agy-console-chat-filter agy-console-node-scope-filter',
    );
    select.dataset.agyAction = 'usage-node-scope';
    select.setAttribute('aria-label', '按运行节点筛选 Token 用量');

    const activeOpt = createNode(
      doc,
      'option',
      undefined,
      '当前节点（' + (activeNodeName || '本地节点') + '）',
    );
    activeOpt.value = USAGE_NODE_SCOPE_ACTIVE;
    activeOpt.disabled = !localNode && !activeNodeId;
    select.append(activeOpt);

    if (localNode) {
      const localOpt = createNode(doc, 'option', undefined, '本地节点');
      localOpt.value = LOCAL_NODE_ID;
      select.append(localOpt);
    }

    for (const node of remoteNodes) {
      const opt = createNode(doc, 'option', undefined, node.name);
      opt.value = node.id;
      select.append(opt);
    }

    const allOpt = createNode(doc, 'option', undefined, '全部节点合计');
    allOpt.value = USAGE_NODE_SCOPE_ALL;
    select.append(allOpt);

    const { valid, fallback } = usageScopes();
    const effective = valid.has(usageNodeScope) ? usageNodeScope : fallback;
    select.value = effective;
    select.dataset.value = effective;
    select.addEventListener('change', () => {
      if (disposed) return;
      const picked = String(select.value ?? '').trim();
      const nextScope = valid.has(picked) ? picked : fallback;
      usageNodeScope = nextScope;
      usageNodeScopeTouched = true;
      select.dataset.value = nextScope;
      writeUsageNodeScopeToStorage(nextScope);
      if (client?.setAcpUsageScope) {
        void client.setAcpUsageScope(nextScope).catch(() => {});
      }
      invalidateUsage();
    });
    return select;
  };

  const renderSummaryCard = (summary: AcpUsageSummary): HTMLElement => {
    const card = createNode(doc, 'section', 'agy-console-card agy-console-summary-card');
    const header = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
    const titleGroup = createNode(doc, 'div', 'agy-console-summary-title-group');
    titleGroup.append(createNode(doc, 'span', 'agy-console-card-title', 'Token 用量'));
    const scopeSelect = buildUsageNodeScopeSelect();
    if (scopeSelect) titleGroup.append(scopeSelect);
    header.append(titleGroup, renderPeriodSwitcher());
    const content = createNode(doc, 'div', 'agy-console-card-body');

    // 顶部大数字 + 缓存命中率徽章（与状态栏悬浮卡片同源排版）
    const hero = createNode(doc, 'div', 'agy-console-hero');
    const heroValue = createNode(doc, 'div', 'agy-console-hero-num');
    const formattedTotal = Math.max(0, Math.trunc(Number(summary.totalTokens) || 0)).toLocaleString('en-US');
    heroValue.append(
      createNode(doc, 'strong', 'agy-console-hero-big', formattedTotal),
      createNode(doc, 'span', 'agy-console-hero-unit', 'toks'),
    );
    const heroHit = createNode(doc, 'div', 'agy-console-hero-hit');
    heroHit.append(
      createNode(doc, 'span', 'agy-console-muted', '缓存命中'),
      createNode(doc, 'span', 'agy-console-hit-badge', formatPercent(summary.cacheHitRate)),
    );
    hero.append(heroValue, heroHit);
    content.append(hero);

    // 三色构成比例条（缓存读取 / 未缓存输入 / 输出）。
    const bar = createNode(doc, 'div', 'agy-console-composite');
    const segments: Array<[number, string, string]> = [
      [summary.cachedReadPercent, 'agy-console-composite-cached', '缓存读取'],
      [summary.newInputPercent, 'agy-console-composite-new', '未缓存输入'],
      [summary.outputPercent, 'agy-console-composite-output', '输出'],
    ];
    for (const [percent, className, label] of segments) {
      const segment = createNode(doc, 'i', 'agy-console-composite-seg ' + className);
      const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
      segment.style.width = clamped + '%';
      segment.title = label + ' ' + formatPercent(clamped);
      segment.dataset.percent = String(Math.round(clamped));
      bar.append(segment);
    }
    content.append(bar);

    const legend = createNode(doc, 'div', 'agy-console-legend');
    for (const [percent, className, label] of segments) {
      const item = createNode(
        doc,
        'span',
        'agy-console-legend-item ' + className,
        label + ' ' + formatPercent(Number(percent) || 0),
      );
      item.dataset.level = className;
      legend.append(item);
    }
    content.append(legend);

    // 三列主构成（无边框细分割线排版，与悬浮卡片一致）
    const metricCell = (label: string, value: string, unit?: string): HTMLElement => {
      const cell = createNode(doc, 'div', 'agy-console-metric');
      cell.append(createNode(doc, 'span', 'agy-console-metric-label', label));
      const valLine = createNode(doc, 'div', 'agy-console-metric-val');
      valLine.append(createNode(doc, 'strong', undefined, value));
      if (unit) valLine.append(createNode(doc, 'span', 'agy-console-metric-unit', unit));
      cell.append(valLine);
      return cell;
    };

    const splitGrid = createNode(doc, 'div', 'agy-console-metric-grid');
    splitGrid.append(
      metricCell('缓存读取', formatCompactTokenCount(summary.cachedReadTokens), ' toks'),
      metricCell('未缓存输入', formatCompactTokenCount(summary.newInputTokens), ' toks'),
      metricCell('输出（含思考）', formatCompactTokenCount(summary.outputWithThoughtTokens), ' toks'),
    );
    content.append(splitGrid);

    const metaGrid = createNode(doc, 'div', 'agy-console-metric-grid');
    metaGrid.append(
      metricCell('调用次数', String(summary.calls), ' 次'),
      metricCell('总 Token', formatCompactTokenCount(summary.totalTokens), ' toks'),
      metricCell('缓存命中率', formatPercent(summary.cacheHitRate)),
    );
    content.append(metaGrid);

    card.append(header, content);
    return card;
  };

  const renderTrendCard = (summary: AcpUsageSummary): HTMLElement => {
    const { card, content } = sectionCard(
      summary.trendGranularity === 'day' ? '用量趋势（按天）' : '用量趋势（按小时）',
    );
    content.append(
      createNode(doc, 'span', 'agy-console-muted', '悬停数据点可查看单点数值'),
    );
    const chart = createNode(doc, 'div', 'agy-console-trend');
    setMarkup(chart, buildUsageTrendSvg(summary.trend, summary.peakBucket));
    content.append(chart);
    return card;
  };

  /** 排行列表本体（切换维度时只重绘这一块，绝不重建整个 body）。 */
  const renderRankList = (content: HTMLElement): void => {
    content.replaceChildren();
    const summary = dashboard?.summary;
    if (!summary) {
      content.append(createNode(doc, 'p', 'agy-console-hint', '暂无排行数据'));
      return;
    }
    const source = rankKind === 'chat' ? summary.chatRanking : summary.modelRanking;
    const items = sortRankItems(source, rankSort);
    if (items.length === 0) {
      content.append(createNode(doc, 'p', 'agy-console-hint', '暂无排行数据'));
      return;
    }
    const list = createNode(doc, 'ol', 'agy-console-rank-list');
    items.slice(0, 20).forEach((item, index) => {
      const row = createNode(doc, 'li', 'agy-console-rank-item');
      row.append(
        createNode(doc, 'span', 'agy-console-rank-index', String(index + 1)),
        createNode(doc, 'span', 'agy-console-rank-label', item.label),
        createNode(
          doc,
          'span',
          'agy-console-rank-meta',
          formatCompactTokenCount(item.totalTokens) +
            ' · ' +
            formatTokenSpeed(item.avgTokensPerSec) +
            ' · ' +
            String(item.calls) +
            ' 次',
        ),
      );
      list.append(row);
    });
    content.append(list);
  };

  const renderRankCard = (): HTMLElement => {
    const { card, content } = sectionCard('排行');
    rankKindGroup = pillGroup<ConsoleRankKind>(
      [
        { value: 'model', label: CONSOLE_RANK_KIND_LABELS.model },
        { value: 'chat', label: CONSOLE_RANK_KIND_LABELS.chat },
      ],
      rankKind,
      (value) => {
        rankKind = value;
        // 原地重绘排行卡片：绝不 body.replaceChildren()，滚动位置完全不动。
        repaintRankCard();
      },
      'agy-console-pill-group agy-console-rank-kind',
    );
    rankSortGroup = pillGroup<ConsoleRankSort>(
      [
        { value: 'tokens', label: CONSOLE_RANK_SORT_LABELS.tokens },
        { value: 'speed', label: CONSOLE_RANK_SORT_LABELS.speed },
        { value: 'calls', label: CONSOLE_RANK_SORT_LABELS.calls },
      ],
      rankSort,
      (value) => {
        rankSort = value;
        repaintRankCard();
      },
      'agy-console-pill-group agy-console-rank-sort',
    );
    const listHost = createNode(doc, 'div', 'agy-console-rank-host');
    rankCardHost = listHost;
    renderRankList(listHost);
    content.append(rankKindGroup, rankSortGroup, listHost);
    return card;
  };

  /**
   * 原地重绘排行卡片内容（保持滚动位置与其余卡片实例不变）。
   *
   * 同时就地刷新两枚胶囊的激活态，避免出现「列表已切换但高亮没跟上」的错觉。
   */
  function repaintRankCard(): void {
    if (disposed) return;
    syncPillGroup(rankKindGroup, rankKind);
    syncPillGroup(rankSortGroup, rankSort);
    if (rankCardHost) renderRankList(rankCardHost);
  }

  const renderUsageTab = (): void => {
    const summary = dashboard?.summary;
    if (!summary) {
      const loadingCard = createNode(doc, 'section', 'agy-console-card agy-console-summary-card');
      const header = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
      const titleGroup = createNode(doc, 'div', 'agy-console-summary-title-group');
      titleGroup.append(createNode(doc, 'span', 'agy-console-card-title', 'Token 用量'));
      const scopeSelect = buildUsageNodeScopeSelect();
      if (scopeSelect) titleGroup.append(scopeSelect);
      header.append(titleGroup, renderPeriodSwitcher());
      const content = createNode(doc, 'div', 'agy-console-card-body');
      content.append(createNode(doc, 'p', 'agy-console-hint', '正在读取本地统计…'));
      loadingCard.append(header, content);
      body.append(loadingCard, renderQuotaCard());
      return;
    }
    body.append(
      renderSummaryCard(summary),
      renderQuotaCard(),
      renderTrendCard(summary),
      renderRankCard(),
    );
  };

  /* ---------------- Tab 2：调用明细 ---------------- */

  /** 明细表 7 列（零美元费用列）。 */
  const DETAILS_HEADERS = [
    '步序',
    '对话',
    '模型',
    '速度',
    '首字',
    '上下文 / 思考 / 正文',
    '缓存',
  ] as const;

  const isPaged = (data: AcpUsageDashboardResponse | null) =>
    typeof data?.hasMore === 'boolean' && Array.isArray(data.chatOptions);

  const chatOptionKey = (item: { chatRef?: string; chatLabel: string }) =>
    isUsageChatRef(item.chatRef) ? item.chatRef : 'label:' + item.chatLabel.trim();

  function collectChatOptions(data: AcpUsageDashboardResponse | null) {
    const groups = new Map<string, { key: string; label: string; count: number }>();
    for (const item of data?.chatOptions ?? data?.records ?? []) {
      const key = chatOptionKey(item);
      if (key === 'label:') continue;
      const group = groups.get(key) ?? { key, label: item.chatLabel.trim() || '未命名会话', count: 0 };
      group.count += 'count' in item ? item.count : 1;
      groups.set(key, group);
    }
    const labels = new Map<string, number>();
    for (const { label } of groups.values()) labels.set(label, (labels.get(label) ?? 0) + 1);
    return Array.from(groups.values(), (group, index) => {
      if (labels.get(group.label)! > 1) {
        group.label += isUsageChatRef(group.key)
          ? '（对话 ' + (index + 1) + ' · ' + group.key.slice(3, 9) + '）' : '（历史未识别）';
      }
      return group;
    });
  }

  const renderDetailsPeriodSwitcher = (): HTMLElement =>
    pillGroup<AcpUsagePeriod>(
      (Object.keys(CONSOLE_PERIOD_LABELS) as AcpUsagePeriod[]).map((value) => ({
        value,
        label: CONSOLE_PERIOD_LABELS[value],
      })),
      detailsPeriod,
      (value) => {
        detailsPeriod = normalizePeriod(value);
        void loadDetails(detailsPeriod);
      },
      'agy-console-pill-group agy-console-periods agy-console-details-periods',
    );

  const renderDetailsTab = (): void => {
    const records = detailsDashboard?.records ?? [];
    const paged = isPaged(detailsDashboard);
    const options = collectChatOptions(detailsDashboard);
    const filtered = detailsChatFilter
      ? records.filter(record => chatOptionKey(record) === detailsChatFilter) : records;
    const visibleRecords = paged ? filtered : filtered.slice(0, visibleLimit);
    const periodTotal = detailsDashboard?.periodRecordCount;
    const allTotal = detailsDashboard?.totalRecordCount;
    const pagedTotal =
      typeof periodTotal === 'number' && Number.isFinite(periodTotal)
        ? periodTotal
        : typeof allTotal === 'number' && Number.isFinite(allTotal)
          ? allTotal
          : records.length;
    const total = paged ? pagedTotal : records.length;
    const count = paged ? detailsDashboard!.filteredRecordCount ?? filtered.length : filtered.length;

    // 工具条常驻：对话筛选下拉 + 独立时间范围胶囊 + 实时计数（空态也保留，随时可切换周期）。
    const toolsBar = createNode(doc, 'div', 'agy-console-details-bar');
    const filterLabel = createNode(
      doc,
      'span',
      'agy-console-details-filter-label',
      CONSOLE_DETAILS_FILTER_LABEL,
    );
    const select = createNode(doc, 'select', 'agy-console-chat-filter');
    select.setAttribute('aria-label', CONSOLE_DETAILS_FILTER_ARIA);
    const allOption = createNode(
      doc,
      'option',
      undefined,
      CONSOLE_DETAILS_FILTER_ALL_LABEL,
    );
    allOption.value = '';
    select.append(allOption);
    for (const item of options) {
      const option = createNode(
        doc,
        'option',
        undefined,
        item.label + ' (' + item.count + ')',
      );
      option.value = item.key;
      select.append(option);
    }
    select.value = detailsChatFilter;
    select.dataset.value = detailsChatFilter;
    select.disabled = options.length === 0 || archiveBusy;
    select.addEventListener('change', () => {
      if (disposed || archiveBusy) return;
      const picked = select.value;
      detailsChatFilter = options.some(item => item.key === picked) ? picked : '';
      visibleLimit = pageSize;
      if (paged) {
        void loadDetails(detailsPeriod);
      } else {
        resetArchiveConfirmation();
        repaintDetailsTable();
      }
    });
    const countText = createNode(
      doc,
      'span',
      'agy-console-details-count',
      detailsChatFilter ? '显示 ' + count + ' / ' + total + ' 条' : '共 ' + total + ' 条',
    );
    toolsBar.append(filterLabel, select, renderDetailsPeriodSwitcher(), countText);
    if (detailsChatFilter && !archiveBusy && !detailsLoading && client?.archiveAcpUsageChats &&
        (filtered.length || options.some(item => item.key === detailsChatFilter))) {
      const ref = detailsChatFilter;
      const armed = confirmUntil > Date.now();
      const button = createButton(doc, 'agy-console-btn agy-console-archive-chat',
        armed ? '确认清理？' : '清理此对话明细');
      button.title = '仅清理该对话的调用明细，完整保留 Token 用量与缓存统计';
      button.dataset.armed = String(armed);
      button.addEventListener('click', () => void archiveSelection(ref));
      toolsBar.append(button);
    }
    body.append(toolsBar);

    if (detailsDashboard === null && detailsLoading) {
      body.append(createNode(doc, 'p', 'agy-console-hint', CONSOLE_DETAILS_LOADING_TEXT));
      return;
    }

    if (records.length === 0) {
      body.append(createNode(doc, 'p', 'agy-console-hint', CONSOLE_DETAILS_EMPTY_TEXT));
      return;
    }

    const wrapper = createNode(doc, 'div', 'agy-console-table-wrap');
    const table = createNode(doc, 'table', 'agy-console-table');
    const thead = createNode(doc, 'thead');
    const headRow = createNode(doc, 'tr');
    for (const label of DETAILS_HEADERS) {
      headRow.append(createNode(doc, 'th', undefined, label));
    }
    thead.append(headRow);
    const tbody = createNode(doc, 'tbody');
    // 老服务端未下发 stepNumber / chatStepNumber 时，前端按当前列表正序兜底计算步序与本对话计数。
    const fallbackStepById = new Map<number, number>();
    const fallbackChatStepById = new Map<number, number>();
    const fallbackChatTotalById = new Map<number, number>();
    const needStepFallback = records.some((item) => !(Number(item?.stepNumber) > 0));
    const needChatStepFallback = records.some(
      (item) => !(Number(item?.chatStepNumber) > 0) || !(Number(item?.chatTotalCount) > 0),
    );
    if (needStepFallback || needChatStepFallback) {
      const stepCounters = new Map<string, number>();
      const chatCounters = new Map<string, number>();
      const chatKeyById = new Map<number, string>();
      const ascending = records
        .slice()
        .sort((left, right) => Number(left.ts) - Number(right.ts) || Number(left.id) - Number(right.id));
      for (const item of ascending) {
        if (needStepFallback) {
          const sid = String(item.shortSessionId ?? '').trim();
          const label = String(item.chatLabel ?? '').trim();
          const key = JSON.stringify([item.nodeId ?? LOCAL_NODE_ID, item.sessionId || sid || item.chatRef || label]);
          const next = (stepCounters.get(key) ?? 0) + 1;
          stepCounters.set(key, next);
          fallbackStepById.set(item.id, next);
        }
        if (needChatStepFallback) {
          const cKey = chatOptionKey(item);
          const nextChat = (chatCounters.get(cKey) ?? 0) + 1;
          chatCounters.set(cKey, nextChat);
          fallbackChatStepById.set(item.id, nextChat);
          chatKeyById.set(item.id, cKey);
        }
      }
      if (needChatStepFallback) {
        for (const [id, cKey] of chatKeyById) {
          fallbackChatTotalById.set(id, chatCounters.get(cKey) ?? 1);
        }
      }
    }
    const referenceNow = nowMs();
    const todayKey = formatLocalDateKey(referenceNow);
    let previousDayKey: string | null = null;
    for (const record of visibleRecords) {
      const recordDayKey = formatLocalDateKey(record.ts);
      const shouldInsertDayDivider =
        recordDayKey.length > 0 &&
        ((previousDayKey !== null && recordDayKey !== previousDayKey) ||
          (previousDayKey === null &&
            detailsPeriod !== 'today' &&
            todayKey.length > 0 &&
            recordDayKey !== todayKey));
      if (shouldInsertDayDivider) {
        const dividerLabel = formatDetailsDayDividerLabel(record.ts, referenceNow);
        if (dividerLabel) {
          const dividerRow = createNode(doc, 'tr', 'agy-console-day-divider');
          dividerRow.dataset.day = recordDayKey;
          const dividerCell = createNode(doc, 'td', 'agy-console-day-divider-cell');
          dividerCell.setAttribute('colspan', String(DETAILS_HEADERS.length));
          dividerCell.append(
            createNode(doc, 'span', 'agy-console-day-divider-label', dividerLabel),
          );
          dividerRow.append(dividerCell);
          tbody.append(dividerRow);
        }
      }
      if (recordDayKey) previousDayKey = recordDayKey;

      const row = createNode(doc, 'tr');
      // 行点击打开提示词查看器：仅在确实携带 sessionId 且外部提供了回调时启用，
      // 绝不给无主记录伪造入口，也不新增任何噪声列。
      const recordNodeId = String(record.nodeId ?? '').trim();
      const rowSessionId =
        String(record.sessionId ?? '').trim() ||
        String(record.shortSessionId ?? '').trim();
      const rawStep = Number(record.stepNumber);
      const displayStep =
        Number.isFinite(rawStep) && rawStep > 0
          ? Math.trunc(rawStep)
          : (fallbackStepById.get(record.id) ?? record.id);
      const inspectable = Boolean(onInspectPrompts) && rowSessionId.length > 0;
      if (inspectable) {
        row.classList.add('is-clickable');
        row.dataset.inspectable = 'true';
        row.title = CONSOLE_DETAILS_INSPECT_TOOLTIP;
        row.addEventListener('click', () => {
          if (disposed || !onInspectPrompts) return;
          detailsScroll = body.scrollTop;
          const focusTurnNumber = record.sourceTurnNumber ?? displayStep;
          onInspectPrompts({
            sessionId: rowSessionId,
            ...(focusTurnNumber > 0 ? { focusTurnNumber } : {}),
            ...(record.id > 0 ? { focusRecordId: record.id } : {}),
            ...(recordNodeId ? { nodeId: recordNodeId } : {}),
          });
        });
      }
      const rawChatStep = Number(record.chatStepNumber);
      const rawChatTotal = Number(record.chatTotalCount);
      const displayChatStep =
        Number.isFinite(rawChatStep) && rawChatStep > 0
          ? Math.trunc(rawChatStep)
          : (fallbackChatStepById.get(record.id) ?? displayStep);
      const displayChatTotal =
        Number.isFinite(rawChatTotal) && rawChatTotal > 0
          ? Math.trunc(rawChatTotal)
          : Math.max(displayChatStep, fallbackChatTotalById.get(record.id) ?? displayChatStep);
      const stepCell = createNode(doc, 'td', 'agy-console-step');
      stepCell.title =
        '当前会话第 ' +
        String(displayStep) +
        ' 步（本对话第 ' +
        String(displayChatStep) +
        ' / ' +
        String(displayChatTotal) +
        ' 条）';
      stepCell.append(
        createNode(doc, 'span', 'agy-console-step-id', '#' + String(displayStep)),
        createNode(doc, 'span', 'agy-console-step-time', formatClockTime(record.ts)),
      );
      // 「对话」列：约 6 个中文字符宽，超出省略号，悬停 title 看全名。
      const chatLabel = String(record.chatLabel ?? '').trim();
      const chatCell = createNode(doc, 'td', 'agy-console-chat');
      const chatText = createNode(
        doc,
        'span',
        'agy-console-chat-text',
        chatLabel || '--',
      );
      const recordNodeName =
        String(record.nodeName ?? '').trim() ||
        (recordNodeId === LOCAL_NODE_ID
          ? '本地节点'
          : recordNodeId
            ? remoteNodes.find((item) => item.id === recordNodeId)?.name || recordNodeId
            : '');
      const showNodeTag =
        Boolean(recordNodeName) &&
        (remoteNodes.length > 0 || (recordNodeId !== '' && recordNodeId !== LOCAL_NODE_ID));
      const fullChatTitle = showNodeTag
        ? (chatLabel ? chatLabel + ' · ' : '') + '节点：' + recordNodeName
        : chatLabel;
      chatText.title = fullChatTitle;
      chatCell.title = fullChatTitle;
      chatCell.append(chatText);
      if (showNodeTag) {
        const nodeTag = createNode(
          doc,
          'span',
          'agy-console-chat-node-tag',
          recordNodeName,
        );
        nodeTag.title = '来源节点：' + recordNodeName;
        chatCell.append(nodeTag);
      }
      const cacheLevel = cacheHitRateLevel(record.cacheHitRate);
      const modelCell = createNode(doc, 'td', 'agy-console-model', record.modelId || '--');
      modelCell.title = record.modelId || '--';
      row.append(
        stepCell,
        chatCell,
        modelCell,
        createNode(doc, 'td', undefined, formatTokenSpeed(record.tokensPerSec)),
        createNode(doc, 'td', undefined, formatFirstTokenLatency(record.ttftMs)),
        createNode(doc, 'td', undefined, formatRecordBreakdown(record)),
        createNode(
          doc,
          'td',
          'agy-console-cache agy-console-cache-' + cacheLevel,
          formatCacheHitRate(record.cacheHitRate),
        ),
      );
      tbody.append(row);
    }
    table.append(thead, tbody);
    wrapper.append(table);
    body.append(wrapper);
    const cursor = currentDetails(detailsPeriod, detailsChatFilter)
      ? detailsDashboard?.nextCursor : undefined;
    if (paged ? detailsDashboard?.hasMore && cursor : filtered.length > visibleLimit) {
      const more = createButton(doc, 'agy-console-btn agy-console-details-more', '加载更多');
      more.disabled = detailsLoading;
      more.addEventListener('click', () => {
        if (disposed || detailsLoading) return;
        if (paged) void loadDetails(detailsPeriod, cursor);
        else {
          visibleLimit += pageSize;
          repaintDetailsTable();
        }
      });
      body.append(more);
    }
    if (visibleRecords.length === 0) {
      body.append(
        createNode(doc, 'p', 'agy-console-hint', CONSOLE_DETAILS_FILTER_EMPTY_TEXT),
      );
    }
  };

  /**
   * 原地重绘「调用明细」（切换对话筛选时调用）。
   *
   * 只重绘明细 Tab 自身的工具条 + 表格，重绘后把滚动位置原样还原，
   * 因此绝不会「筛选一下跳回第一行」。
   */
  function repaintDetailsTable(): void {
    if (disposed) return;
    const previousScrollTop =
      Number((body as unknown as { scrollTop?: number }).scrollTop) || 0;
    body.replaceChildren();
    renderDetailsTab();
    body.scrollTop = previousScrollTop;
  }

  /* ---------------- 诊断日志（纯按需加载，零轮询） ---------------- */

  /**
   * 按需拉取一次诊断日志（切到该 Tab / 点击「刷新」/ 清空后刷新空态时调用）。
   *
   * 红线：绝不 setInterval、绝不在其它 Tab 或弹窗关闭时偷偷请求；失败只做
   * 一次性轻提示并保留既有列表，绝不打断阅读。
   */
  const loadLogs = async (): Promise<void> => {
    // 防御式收口：注入的客户端若来自旧版本（无该接口）就保持空态，绝不抛错。
    if (disposed || !client || typeof client.getAcpLogs !== 'function') {
      if (!disposed) render();
      return;
    }
    if (logsLoading) return;
    logsLoading = true;
    render();
    let failed = false;
    try {
      const response = await client.getAcpLogs({
        level: logLevelFilter,
        limit: CONSOLE_LOG_DEFAULT_LIMIT,
      });
      if (disposed) return;
      const next = normalizeAcpLogsResponse(response);
      logsData = next;
      // 开关状态以服务端回执为唯一真值：旧服务端没有该字段时按 false 收口。
      // 切换请求飞行中绝不被一次并发的列表刷新覆盖，避免开关自己打自己。
      if (!debugToggling) debugEnabled = next.debugEnabled === true;
      // 拉取成功后顺手剔除已经不存在的展开项，避免集合无限增长。
      const alive = new Set(next.entries.map((entry) => entry.id));
      for (const id of [...expandedLogIds]) {
        if (!alive.has(id)) expandedLogIds.delete(id);
      }
    } catch {
      // 旧服务端 404 / 网络异常都由 client 归一化成空列表，这里只兜底极端情况。
      failed = true;
    }
    if (disposed) return;
    logsLoading = false;
    if (failed) toast(CONSOLE_LOG_LOAD_FAILED_TEXT);
    render();
  };

  /** 把本地诊断报告写入剪贴板（不可用时降级为手动复制提示）。 */
  const copyLogsReport = async (): Promise<void> => {
    if (disposed || logsCopying) return;
    const entries = logsData?.entries ?? [];
    const report = formatAcpDiagnosticReport(entries);
    if (!report) {
      toast(CONSOLE_LOG_COPY_EMPTY_TEXT);
      return;
    }
    logsCopying = true;
    render();
    let copied = false;
    try {
      copied = await copyToClipboard(report);
    } catch {
      // 剪贴板实现意外抛错同样只降级为「请手动复制」，绝不卡死按钮。
      copied = false;
    } finally {
      // 红线：无论成功、失败还是异常，logsCopying 必须复位并重绘，
      // 否则「复制中…」会永久卡在禁用态，人类再也点不动这个按钮。
      if (!disposed) {
        logsCopying = false;
        if (!disposed) render();
      }
    }
    if (disposed) return;
    toast(copied ? CONSOLE_LOG_COPIED_TEXT : CONSOLE_LOG_COPY_FALLBACK_TEXT);
  };

  /** 清空服务端诊断日志并立即刷新为空态（单次请求，绝不重试）。 */
  const clearLogs = async (): Promise<void> => {
    if (disposed || logsClearing) return;
    if (!client || typeof client.clearAcpLogs !== 'function') {
      toast(CONSOLE_LOG_CLEAR_FAILED_TEXT);
      return;
    }
    logsClearing = true;
    render();
    let cleared = false;
    try {
      const result = normalizeAcpLogsClearResponse(await client.clearAcpLogs());
      if (disposed) return;
      cleared = result.ok === true;
      // 清空不改变开关：如实采纳服务端回显，省掉一次额外 GET。
      if (cleared && !debugToggling) debugEnabled = result.debugEnabled === true;
    } catch {
      cleared = false;
    }
    if (disposed) return;
    logsClearing = false;
    if (cleared) {
      // 清空成功：本地立即落空态，再按需拉一次确认服务端确实已空。
      // 红线：清空**绝不改变** Debug 开关，响应里如实回显当前状态。
      logsData = { ok: true, total: 0, entries: [], debugEnabled };
      expandedLogIds.clear();
      toast(CONSOLE_LOG_CLEARED_TEXT);
      await loadLogs();
      return;
    }
    toast(CONSOLE_LOG_CLEAR_FAILED_TEXT);
    render();
  };

  /**
   * 切换「Debug 详细诊断日志」开关（单次请求 + 防重入 + 失败回滚）。
   *
   * 红线：
   * - `debugToggling` 期间一律早退，绝不连点连发；
   * - 只有后端明确回执 `ok === true` 才采纳新状态，否则回滚开关并轻提示一次；
   * - 成功后立刻按需刷新一次日志列表（人类刚开开关就想看到 debug 条目）；
   * - 纯按需单次请求，绝不 setInterval 轮询。
   */
  const toggleDebugLog = async (next: boolean): Promise<void> => {
    if (disposed || debugToggling) return;
    if (!client || typeof client.setAcpDiagnosticDebug !== 'function') {
      toast(CONSOLE_LOG_DEBUG_TOGGLE_FAILED_TEXT);
      render();
      return;
    }
    const previous = debugEnabled;
    debugToggling = true;
    render();
    let applied = false;
    try {
      const result = await client.setAcpDiagnosticDebug(next === true);
      if (disposed) return;
      applied = result?.ok === true;
      if (applied) debugEnabled = result.debugEnabled === true;
    } catch {
      applied = false;
    }
    if (disposed) return;
    debugToggling = false;
    if (!applied) {
      // 回滚到调用前的旧值：界面绝不停在一个后端并未生效的状态上。
      debugEnabled = previous;
      toast(CONSOLE_LOG_DEBUG_TOGGLE_FAILED_TEXT);
      render();
      return;
    }
    if (debugEnabled) {
      // 刚开启：立刻按需拉一次，让徽章与条目即时可见。
      await loadLogs();
    } else {
      render();
    }
    if (disposed) return;
    toast(debugEnabled ? CONSOLE_LOG_DEBUG_ON_TEXT : CONSOLE_LOG_DEBUG_OFF_TEXT);
  };

  /* ---------------- Tab 4：诊断日志 ---------------- */

  /** 把任意脏级别收口成四档（渲染配色用）。 */
  const readLogLevel = normalizeConsoleLogLevel;

  /**
   * 取当前应展示的日志条目（服务端已按 level 过滤，这里只做兜底再筛一次）。
   *
   * 兜底的必要性：旧服务端可能忽略 `level` 查询参数，前端再筛一次可保证
   * 「仅报错 / 告警+报错」在任何服务端版本下都名副其实。
   */
  function visibleLogEntries(): AcpDiagnosticLogEntry[] {
    const entries = logsData?.entries ?? [];
    if (logLevelFilter === 'all') return entries;
    return entries.filter((entry) => {
      const level = readLogLevel(entry.level);
      if (logLevelFilter === 'error') return level === 'error';
      if (logLevelFilter === 'debug') return level === 'debug';
      // warn：告警 + 报错（debug / info 一律不进入该筛选）。
      return level === 'warn' || level === 'error';
    });
  }

  /**
   * 渲染单条日志：时间 / 级别徽标 / 分类标签 / 摘要；
   * 报错条目额外渲染「错误代码 + 小箭头」与可折叠含义面板。
   */
  const renderLogItem = (entry: AcpDiagnosticLogEntry): HTMLElement => {
    const level = readLogLevel(entry.level);
    const item = createNode(doc, 'div', 'agy-console-log-item is-' + level);
    item.setAttribute('data-log-id', String(entry.id));
    item.setAttribute('data-level', level);

    const head = createNode(doc, 'div', 'agy-console-log-head');
    const summary = createNode(
      doc,
      'span',
      'agy-console-log-summary',
      String(entry.summary ?? ''),
    );
    summary.title = String(entry.summary ?? '');
    head.append(
      createNode(doc, 'span', 'agy-console-log-time', formatLogClockTime(entry.ts)),
      createNode(
        doc,
        'span',
        'agy-console-log-level agy-console-log-level-' + level,
        formatLogLevelLabel(level),
      ),
      createNode(
        doc,
        'span',
        'agy-console-log-category',
        formatLogCategoryLabel(entry.category),
      ),
      summary,
    );
    item.append(head);

    if (!hasLogExplainable(entry)) return item;

    const codeRow = createNode(doc, 'div', 'agy-console-log-code-row');
    const code = String(entry.errorCode ?? '').trim();
    const codeBadge = createNode(doc, 'code', 'agy-console-log-code', code);
    codeBadge.setAttribute('data-log-code', code);
    const explain = String(entry.errorExplanation ?? '').trim();
    if (explain) codeBadge.title = explain;

    let expanded = expandedLogIds.has(entry.id);
    const arrow = createButton(
      doc,
      'agy-console-log-arrow',
      expanded ? CONSOLE_LOG_ARROW_EXPANDED : CONSOLE_LOG_ARROW_COLLAPSED,
    );
    arrow.setAttribute('data-agy-action', 'toggle-log-explain');
    arrow.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    arrow.setAttribute('aria-label', CONSOLE_LOG_ARROW_ARIA_LABEL);
    arrow.title = expanded ? CONSOLE_LOG_COLLAPSE_TOOLTIP : CONSOLE_LOG_EXPAND_TOOLTIP;
    arrow.setAttribute('data-log-id', String(entry.id));

    const panel = createNode(doc, 'div', 'agy-console-log-explain');
    panel.setAttribute('data-log-explain-id', String(entry.id));
    panel.hidden = !expanded;
    const meaningTitle = createNode(
      doc,
      'p',
      'agy-console-log-explain-title',
      CONSOLE_LOG_MEANING_LABEL,
    );
    const meaningText = createNode(
      doc,
      'p',
      'agy-console-log-explain-text',
      explain || CONSOLE_LOG_EXPLAIN_FALLBACK_TEXT,
    );
    panel.append(meaningTitle, meaningText);
    const pairs = formatLogMetaPairs(entry.meta);
    if (pairs.length > 0) {
      panel.append(
        createNode(
          doc,
          'p',
          'agy-console-log-explain-title',
          CONSOLE_LOG_META_LABEL,
        ),
      );
      const metaList = createNode(doc, 'div', 'agy-console-log-meta');
      for (const pair of pairs) {
        const row = createNode(doc, 'span', 'agy-console-log-meta-pair');
        const key = createNode(doc, 'span', 'agy-console-log-meta-key', pair.key);
        const value = createNode(doc, 'span', 'agy-console-log-meta-value', pair.value);
        row.append(key, value);
        metaList.append(row);
      }
      panel.append(metaList);
    }

    arrow.addEventListener('click', () => {
      if (disposed) return;
      // 纯本地展开 / 收起：绝不发任何网络请求，也不重建列表（滚动位置零跳动）。
      expanded = !expanded;
      if (expanded) expandedLogIds.add(entry.id);
      else expandedLogIds.delete(entry.id);
      arrow.textContent = expanded ? CONSOLE_LOG_ARROW_EXPANDED : CONSOLE_LOG_ARROW_COLLAPSED;
      arrow.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      arrow.title = expanded ? CONSOLE_LOG_COLLAPSE_TOOLTIP : CONSOLE_LOG_EXPAND_TOOLTIP;
      panel.hidden = !expanded;
    });

    codeRow.append(codeBadge, arrow);
    item.append(codeRow, panel);
    return item;
  };

  /* ---------------- Tab 3：控制中心 ---------------- */

  const renderEngineModeCard = (): HTMLElement => {
    const { card, content } = sectionCard('引擎模式');
    content.append(
      createNode(
        doc,
        'p',
        'agy-console-mode-current',
        engineMode === 'acp' ? '当前：ACP 模式' : '当前：安全模式',
      ),
    );
    if (lockedByEnv) {
      content.append(createNode(doc, 'p', 'agy-console-hint', CONSOLE_ENV_LOCKED_TEXT));
    }
    if (engineMode === 'acp') {
      const switchSafe = createButton(
        doc,
        'agy-console-btn agy-console-switch-mode',
        CONSOLE_SWITCH_SAFE_TEXT,
      );
      switchSafe.dataset.agyAction = 'switch-safe-mode';
      switchSafe.disabled = lockedByEnv;
      switchSafe.title = lockedByEnv
        ? CONSOLE_ENV_LOCKED_TEXT
        : CONSOLE_SWITCH_SAFE_TEXT;
      switchSafe.addEventListener('click', () => {
        if (lockedByEnv) {
          toast(CONSOLE_ENV_LOCKED_TEXT);
          return;
        }
        void options.onSwitchMode?.('safe');
      });
      content.append(switchSafe);
      return card;
    }

    const switchAcp = createButton(
      doc,
      'agy-console-btn agy-console-switch-mode',
      CONSOLE_SWITCH_ACP_TEXT,
    );
    switchAcp.dataset.agyAction = 'switch-acp-mode';
    switchAcp.setAttribute('aria-expanded', modeConfirmExpanded ? 'true' : 'false');
    switchAcp.disabled = lockedByEnv;
    switchAcp.classList.toggle('is-armed', modeConfirmExpanded);

    const confirm = createNode(doc, 'div', 'agy-console-mode-confirm');
    confirm.setAttribute('role', 'note');
    confirm.classList.toggle('agy-hidden', !modeConfirmExpanded);
    const confirmText = createNode(
      doc,
      'span',
      'agy-console-mode-confirm-text',
      ENGINE_MODE_CONFIRM_NOTICE_TEXT,
    );
    const confirmActions = createNode(doc, 'div', 'agy-console-mode-confirm-actions');
    const accept = createButton(
      doc,
      'agy-console-btn is-primary',
      CONSOLE_SWITCH_ACP_CONFIRM_TEXT,
    );
    accept.dataset.agyAction = 'switch-acp-confirm';
    const cancel = createButton(doc, 'agy-console-btn', CONSOLE_SWITCH_CANCEL_TEXT);
    cancel.dataset.agyAction = 'switch-acp-cancel';
    accept.addEventListener('click', () => {
      modeConfirmExpanded = false;
      render();
      void options.onSwitchMode?.('acp');
    });
    cancel.addEventListener('click', () => {
      modeConfirmExpanded = false;
      render();
    });
    confirmActions.append(accept, cancel);
    confirm.append(confirmText, confirmActions);

    switchAcp.addEventListener('click', () => {
      if (lockedByEnv) {
        toast(CONSOLE_ENV_LOCKED_TEXT);
        return;
      }
      modeConfirmExpanded = !modeConfirmExpanded;
      render();
    });
    content.append(switchAcp, confirm);
    return card;
  };

  const loadLanAccessStatus = async (): Promise<void> => {
    if (!allowLanAccess) return;
    if (disposed || lanAccessLoading) return;
    const fetcher =
      typeof options.fetchLanAccessStatus === 'function'
        ? options.fetchLanAccessStatus
        : typeof client?.getLanAccessStatus === 'function'
          ? () => client.getLanAccessStatus!()
          : null;
    if (!fetcher) return;
    lanAccessLoading = true;
    try {
      const result = await fetcher();
      if (disposed) return;
      if (result && typeof result === 'object') {
        lanAccess = result;
        if (lanWizardMode === 'closed' && result.username) {
          lanUsernameDraft = result.username;
        }
      }
    } catch {
      // 探测失败静默降级，绝不阻断控制中心其它卡片。
    } finally {
      lanAccessLoading = false;
      if (!disposed && opened && activeTab === 'control') render();
    }
  };

  const submitLanAccess = async (payload: LanAccessUpdateRequest): Promise<void> => {
    if (disposed || !allowLanAccess || lanAccessBusy || restarting) return;
    const updater =
      typeof options.updateLanAccess === 'function'
        ? options.updateLanAccess
        : typeof client?.setLanAccess === 'function'
          ? (req: LanAccessUpdateRequest) => client.setLanAccess!(req)
          : null;
    if (!updater) {
      lanNotice = { kind: 'error', text: '当前环境不支持在此修改局域网访问' };
      render();
      return;
    }
    lanAccessBusy = true;
    lanNotice = null;
    render();
    let result: LanAccessUpdateResponse | null = null;
    try {
      result = await updater(payload);
    } catch {
      result = {
        ok: false,
        supported: false,
        enabled: lanAccess?.enabled === true,
        hasPassword: lanAccess?.hasPassword === true,
        username: lanAccess?.username || 'user',
        host: lanAccess?.host || '127.0.0.1',
        port: lanAccess?.port || 0,
        lanUrls: lanAccess?.lanUrls || [],
        loopbackClient: true,
        message: '更新局域网配置失败，请稍后重试',
      };
    }
    if (disposed) return;
    lanAccessBusy = false;
    if (!result || result.ok !== true) {
      const msg = result?.message || '更新局域网配置失败，请稍后重试';
      lanNotice = { kind: 'error', text: msg };
      toast(msg);
      render();
      return;
    }
    lanAccess = {
      ok: true,
      supported: result.supported,
      enabled: result.enabled,
      hasPassword: result.hasPassword,
      username: result.username || 'user',
      host: result.host || '127.0.0.1',
      port: result.port || 0,
      lanUrls: Array.isArray(result.lanUrls) ? result.lanUrls : [],
      loopbackClient: result.loopbackClient !== false,
    };
    lanUsernameDraft = lanAccess.username;
    lanPasswordDraft = '';
    lanWizardMode = 'closed';
    lanNotice = {
      kind: 'ok',
      text: result.enabled
        ? '已保存局域网访问配置，正在重启服务生效…'
        : '已关闭局域网访问，正在重启服务生效…',
    };
    if (result.restarting === true) {
      restarting = true;
      if (restartWatchdog !== null) {
        clearTimeout(restartWatchdog);
        restartWatchdog = null;
      }
      restartWatchdog = setTimeout(() => {
        restartWatchdog = null;
        if (disposed || !restarting) return;
        restarting = false;
        toast('服务重连超时，请稍后手动刷新页面');
        render();
      }, 45_000);
    }
    toast(lanNotice.text);
    render();
  };

  const renderLanAccessBlock = (): HTMLElement => {
    const block = createNode(doc, 'div', 'agy-console-lan-block');
    const row = createNode(doc, 'div', 'agy-console-option-row');
    const textWrap = createNode(doc, 'div', 'agy-console-option-text');
    const enabled = lanAccess?.enabled === true;
    const supported = lanAccess?.supported === true;
    const loopbackClient = lanAccess?.loopbackClient !== false;
    const statusSuffix = enabled
      ? lanAccess?.hasPassword
        ? '（已开启 · 密码保护）'
        : '（已开启 · 无密码）'
      : '（仅本机 127.0.0.1）';

    textWrap.append(
      createNode(doc, 'span', 'agy-console-option-title', '局域网访问' + statusSuffix),
      createNode(
        doc,
        'p',
        'agy-console-option-desc',
        '开启后允许同局域网手机或平板访问本机酒馆（/v1 模型接口仍严格锁定本机）。',
      ),
    );

    const switchWrap = createNode(doc, 'label', 'agy-console-switch');
    const toggle = createNode(doc, 'input', 'agy-console-switch-input');
    toggle.id = 'agy-console-lan-toggle';
    toggle.type = 'checkbox';
    toggle.checked = enabled || lanWizardMode === 'enable';
    toggle.disabled = !supported || !loopbackClient || lanAccessBusy || restarting;
    toggle.dataset.agyAction = 'lan-access-toggle';
    toggle.setAttribute('aria-label', '局域网访问开关');
    toggle.setAttribute('aria-checked', toggle.checked ? 'true' : 'false');
    const track = createNode(doc, 'span', 'agy-console-switch-track');
    track.append(createNode(doc, 'i', 'agy-console-switch-knob'));
    toggle.addEventListener('change', () => {
      if (!supported || !loopbackClient || lanAccessBusy || restarting) return;
      lanNotice = null;
      if (!enabled) {
        lanWizardMode = lanWizardMode === 'enable' ? 'closed' : 'enable';
        lanAuthChoice = 'password';
        lanPasswordDraft = '';
      } else {
        lanWizardMode = lanWizardMode === 'disable' ? 'closed' : 'disable';
      }
      render();
    });
    switchWrap.append(toggle, track);
    row.append(textWrap, switchWrap);
    block.append(row);

    if (!supported) {
      block.append(
        createNode(
          doc,
          'p',
          'agy-console-hint',
          '当前由外部酒馆或 Docker 托管，请在其启动参数或 config.yaml 中调整监听地址。',
        ),
      );
    } else if (!loopbackClient) {
      block.append(
        createNode(
          doc,
          'p',
          'agy-console-hint',
          '为保护本机安全，请在本机浏览器中修改局域网访问设置。',
        ),
      );
    }

    if (lanWizardMode === 'enable' && supported && loopbackClient) {
      const wizard = createNode(doc, 'div', 'agy-console-lan-wizard');
      wizard.dataset.agyLanWizard = 'enable';
      wizard.append(
        createNode(
          doc,
          'p',
          'agy-console-option-title',
          '开启局域网访问前，是否设置访问密码？',
        ),
      );
      const seg = createNode(doc, 'div', 'agy-console-segmented');
      const btnPass = createButton(
        doc,
        'agy-console-segment' + (lanAuthChoice === 'password' ? ' is-active' : ''),
        '设置密码（推荐）',
      );
      btnPass.dataset.agyLanChoice = 'password';
      btnPass.addEventListener('click', () => {
        lanAuthChoice = 'password';
        lanNotice = null;
        render();
      });
      const btnNoPass = createButton(
        doc,
        'agy-console-segment' + (lanAuthChoice === 'no_password' ? ' is-active' : ''),
        '不设密码（关闭白名单）',
      );
      btnNoPass.dataset.agyLanChoice = 'no_password';
      btnNoPass.addEventListener('click', () => {
        lanAuthChoice = 'no_password';
        lanNotice = null;
        render();
      });
      seg.append(btnPass, btnNoPass);
      wizard.append(seg);

      if (lanAuthChoice === 'password') {
        if (lanAccess?.hasPassword) {
          const keepNote = createNode(
            doc,
            'p',
            'agy-console-hint',
            '当前已配置 SillyTavern 访问密码，可直接沿用，也可在此输入新密码更新。',
          );
          const keepBtn = createButton(doc, 'agy-console-btn', '沿用已有密码并开启（将重启服务）');
          keepBtn.dataset.agyAction = 'lan-confirm-keep-password';
          keepBtn.disabled = lanAccessBusy || restarting;
          keepBtn.addEventListener('click', () => {
            void submitLanAccess({ enabled: true, authMode: 'keep_password' });
          });
          wizard.append(keepNote, keepBtn);
        }
        const fields = createNode(doc, 'div', 'agy-console-lan-fields');
        const userInput = createNode(doc, 'input', 'agy-console-lan-input');
        userInput.type = 'text';
        userInput.value = lanUsernameDraft;
        userInput.placeholder = '访问用户名（默认 user）';
        userInput.dataset.agyField = 'lan-username';
        userInput.addEventListener('input', () => {
          lanUsernameDraft = userInput.value;
        });
        const passInput = createNode(doc, 'input', 'agy-console-lan-input');
        passInput.type = 'password';
        passInput.value = lanPasswordDraft;
        passInput.placeholder = '输入访问密码（仅写入本机 config.yaml）';
        passInput.dataset.agyField = 'lan-password';
        passInput.addEventListener('input', () => {
          lanPasswordDraft = passInput.value;
        });
        fields.append(userInput, passInput);
        wizard.append(fields);

        const actions = createNode(doc, 'div', 'agy-console-lan-actions');
        const submitBtn = createButton(
          doc,
          'agy-console-btn agy-console-primary',
          '保存密码并开启（将重启服务）',
        );
        submitBtn.dataset.agyAction = 'lan-confirm-password';
        submitBtn.disabled = lanAccessBusy || restarting;
        submitBtn.addEventListener('click', () => {
          if (!lanPasswordDraft.trim()) {
            lanNotice = { kind: 'error', text: '请输入非空访问密码，或切换为「不设密码」确认开启。' };
            render();
            return;
          }
          void submitLanAccess({
            enabled: true,
            authMode: 'password',
            username: lanUsernameDraft.trim() || 'user',
            password: lanPasswordDraft,
          });
        });
        const cancelBtn = createButton(doc, 'agy-console-btn', '取消');
        cancelBtn.dataset.agyAction = 'lan-cancel';
        cancelBtn.addEventListener('click', () => {
          lanWizardMode = 'closed';
          lanPasswordDraft = '';
          lanNotice = null;
          render();
        });
        actions.append(submitBtn, cancelBtn);
        wizard.append(actions);
      } else {
        wizard.append(
          createNode(
            doc,
            'p',
            'agy-console-risk-note',
            '不设密码将自动关闭 SillyTavern IP 白名单，同局域网内任意设备均可直接打开本机酒馆页面（仅限可信家庭局域网，公共 Wi-Fi 请勿使用）。',
          ),
        );
        const actions = createNode(doc, 'div', 'agy-console-lan-actions');
        const confirmNoPassBtn = createButton(
          doc,
          'agy-console-btn agy-console-danger',
          '确认不设密码并开启（将重启服务）',
        );
        confirmNoPassBtn.dataset.agyAction = 'lan-confirm-no-password';
        confirmNoPassBtn.disabled = lanAccessBusy || restarting;
        confirmNoPassBtn.addEventListener('click', () => {
          void submitLanAccess({
            enabled: true,
            authMode: 'no_password',
            confirmNoPassword: true,
          });
        });
        const cancelBtn = createButton(doc, 'agy-console-btn', '取消');
        cancelBtn.dataset.agyAction = 'lan-cancel';
        cancelBtn.addEventListener('click', () => {
          lanWizardMode = 'closed';
          lanNotice = null;
          render();
        });
        actions.append(confirmNoPassBtn, cancelBtn);
        wizard.append(actions);
      }
      block.append(wizard);
    } else if (lanWizardMode === 'disable' && supported && loopbackClient) {
      const wizard = createNode(doc, 'div', 'agy-console-lan-wizard');
      wizard.dataset.agyLanWizard = 'disable';
      wizard.append(
        createNode(
          doc,
          'p',
          'agy-console-option-desc',
          '关闭局域网访问将收回监听至本机 127.0.0.1 并恢复 IP 白名单，确认后将自动重启服务生效。',
        ),
      );
      const actions = createNode(doc, 'div', 'agy-console-lan-actions');
      const confirmOffBtn = createButton(
        doc,
        'agy-console-btn agy-console-primary',
        '确认关闭并重启服务',
      );
      confirmOffBtn.dataset.agyAction = 'lan-confirm-disable';
      confirmOffBtn.disabled = lanAccessBusy || restarting;
      confirmOffBtn.addEventListener('click', () => {
        void submitLanAccess({ enabled: false });
      });
      const cancelBtn = createButton(doc, 'agy-console-btn', '取消');
      cancelBtn.dataset.agyAction = 'lan-cancel';
      cancelBtn.addEventListener('click', () => {
        lanWizardMode = 'closed';
        lanNotice = null;
        render();
      });
      actions.append(confirmOffBtn, cancelBtn);
      wizard.append(actions);
      block.append(wizard);
    }

    if (enabled && Array.isArray(lanAccess?.lanUrls) && lanAccess.lanUrls.length > 0) {
      const urlsWrap = createNode(doc, 'div', 'agy-console-lan-urls');
      for (const lanUrl of lanAccess.lanUrls) {
        const urlRow = createNode(doc, 'div', 'agy-console-lan-url-row');
        urlRow.append(createNode(doc, 'span', '', lanUrl));
        const copyBtn = createButton(doc, 'agy-console-btn', '复制地址');
        copyBtn.dataset.agyAction = 'lan-copy-url';
        copyBtn.addEventListener('click', () => {
          void copyToClipboard(lanUrl)
            .then((copied) => {
              if (disposed) return;
              toast(copied ? '局域网地址已复制' : '请手动选中地址复制');
            })
            .catch(() => {
              if (!disposed) toast('请手动选中地址复制');
            });
        });
        urlRow.append(copyBtn);
        urlsWrap.append(urlRow);
      }
      block.append(urlsWrap);
    }

    if (lanNotice) {
      block.append(
        createNode(
          doc,
          'p',
          lanNotice.kind === 'ok' ? 'agy-console-ok' : 'agy-console-error',
          lanNotice.text,
        ),
      );
    }

    return block;
  };

  const renderServiceCard = (): HTMLElement => {
    const { card, content } = sectionCard('服务管理');
    content.append(renderLanAccessBlock());
    return card;
  };

  const runClearUsage = async (): Promise<void> => {
    let failed = false;
    try {
      const result = options.onClearUsage
        ? await options.onClearUsage()
        : client
          ? await client.clearAcpUsage()
          : { ok: false };
      if (result && (result as { ok?: boolean }).ok === false) failed = true;
    } catch {
      failed = true;
    }
    if (disposed) return;
    if (failed) {
      toast('清空本地统计失败，请稍后重试');
    } else {
      toast('本地统计已清空');
      dashboard = null;
      detailsDashboard = null;
      if (opened && activeTab === 'usage') void loadUsage(period);
      if (opened && activeTab === 'details') void loadDetails(detailsPeriod);
    }
    render();
  };

  const renderSessionCard = (): HTMLElement => {
    const card = createNode(doc, 'section', 'agy-console-card agy-console-session-card');
    const header = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
    header.append(createNode(doc, 'span', 'agy-console-card-title', '运行状态与会话'));

    // 原外部状态栏里的「ACP 就绪 / ACP 已连接 / ACP 生成中」统一收纳在这里
    const effectiveStatus = statusText || (engineMode === 'acp' ? 'ACP 就绪' : '安全模式');
    const statusCode =
      effectiveStatus.includes('生成')
        ? 'generating'
        : effectiveStatus.includes('已连接') || effectiveStatus.includes('就绪')
          ? 'ready'
          : 'idle';
    const statusPill = createNode(doc, 'span', 'agy-console-status-pill');
    statusPill.dataset.acpStatus = statusCode;
    statusPill.append(
      createNode(doc, 'i', 'agy-console-status-dot'),
      createNode(doc, 'span', 'agy-console-status-text', effectiveStatus),
    );
    header.append(statusPill);

    const content = createNode(doc, 'div', 'agy-console-card-body');
    const infoGrid = createNode(doc, 'div', 'agy-console-info-grid');

    const sessionCell = createNode(doc, 'div', 'agy-console-info-item');
    sessionCell.append(createNode(doc, 'span', 'agy-console-metric-label', '会话标识'));
    const sessionText = acpSessionId
      ? 'ACP 会话：' + acpSessionId
      : bindingSummary || '尚未建立会话（首轮自动创建）';
    const sessionNode = createNode(doc, 'p', 'agy-console-session', sessionText);
    sessionNode.title = sessionText;
    sessionCell.append(sessionNode);

    const modelCell = createNode(doc, 'div', 'agy-console-info-item');
    modelCell.append(createNode(doc, 'span', 'agy-console-metric-label', '当前模型'));
    modelCell.append(
      createNode(doc, 'p', 'agy-console-model-name', selectedModel || '--'),
    );

    infoGrid.append(sessionCell, modelCell);
    content.append(infoGrid);

    const contextView = formatContextBadge(contextUsage);
    const contextNode = createNode(
      doc,
      'p',
      'agy-console-muted',
      contextView.tooltip.replace(' · 点击打开控制台', ''),
    );
    contextNode.dataset.level = contextView.level;
    content.append(contextNode);

    const actions = createNode(doc, 'div', 'agy-console-card-actions');
    const button = createButton(
      doc,
      'agy-console-btn agy-console-clear-usage',
      CONSOLE_CLEAR_USAGE_TEXT,
    );
    button.dataset.agyAction = 'clear-usage';
    button.dataset.armed = 'false';
    clearButton = button;
    button.addEventListener('click', () => {
      const current = now();
      if (clearArmedUntil <= current) {
        clearArmedUntil = current + CONSOLE_CONFIRM_WINDOW_MS;
        paintConfirmButtons();
        return;
      }
      clearArmedUntil = 0;
      paintConfirmButtons();
      void runClearUsage();
    });
    actions.append(button);
    content.append(actions);
    card.append(header, content);
    return card;
  };

  const renderNoticeCard = (): HTMLElement => {
    const { card, content } = sectionCard('使用说明');
    content.append(createNode(doc, 'p', 'agy-console-notice', ACP_MODE_NOTICE_TEXT));
    return card;
  };

  /**
   * 切换「兼容 assistant 续写预填」开关。
   *
   * 乐观更新 + 失败回滚：请求期间禁用开关并就地给出「正在保存…」，
   * 失败则立刻恢复原状态并轻提示，绝不留下与服务端不一致的幻觉状态。
   */
  const togglePrefillCompat = async (next: boolean): Promise<void> => {
    if (disposed || prefillSaving) return;
    const previous = compatAssistantPrefill;
    compatAssistantPrefill = next;
    prefillSaving = true;
    render();
    let failed = false;
    let errorMessage = '';
    try {
      if (!client) {
        failed = true;
      } else {
        const result = await client.setAcpPreferences({
          compatAssistantPrefill: next,
        });
        if (result.ok !== true) {
          failed = true;
          const rawMessage = String(result.error ?? '').trim();
          // 服务端回的是英文机器可读文案时统一改用本地化可读提示。
          errorMessage = /[\u4e00-\u9fa5]/.test(rawMessage) ? rawMessage : '';
        } else {
          compatAssistantPrefill = result.compatAssistantPrefill === true;
        }
      }
    } catch {
      failed = true;
    }
    if (disposed) return;
    prefillSaving = false;
    if (failed) {
      compatAssistantPrefill = previous;
      toast(errorMessage || CONSOLE_PREFILL_COMPAT_SAVE_FAILED_TEXT);
    }
    render();
  };

  const renderPrefillCompatCard = (): HTMLElement => {
    const { card, content } = sectionCard('增量引擎兼容');
    const row = createNode(doc, 'div', 'agy-console-option-row');
    const textWrap = createNode(doc, 'div', 'agy-console-option-text');
    textWrap.append(
      createNode(doc, 'span', 'agy-console-option-title', CONSOLE_PREFILL_COMPAT_TITLE),
      createNode(
        doc,
        'p',
        'agy-console-option-desc',
        CONSOLE_PREFILL_COMPAT_DESCRIPTION,
      ),
    );

    const switchWrap = createNode(doc, 'label', 'agy-console-switch');
    const toggle = createNode(doc, 'input', 'agy-console-switch-input');
    toggle.id = CONSOLE_PREFILL_COMPAT_TOGGLE_ID;
    toggle.type = 'checkbox';
    toggle.checked = compatAssistantPrefill;
    toggle.disabled = prefillSaving;
    toggle.setAttribute(
      'aria-label',
      CONSOLE_PREFILL_COMPAT_TITLE,
    );
    toggle.setAttribute('aria-checked', compatAssistantPrefill ? 'true' : 'false');
    toggle.dataset.checked = compatAssistantPrefill ? 'true' : 'false';
    const track = createNode(doc, 'span', 'agy-console-switch-track');
    track.append(createNode(doc, 'i', 'agy-console-switch-knob'));
    toggle.addEventListener('change', () => {
      const checked = !compatAssistantPrefill;
      void togglePrefillCompat(checked);
    });
    switchWrap.append(toggle, track);

    row.append(textWrap, switchWrap);
    content.append(row);
    if (prefillSaving) {
      content.append(
        createNode(doc, 'p', 'agy-console-muted', CONSOLE_PREFILL_COMPAT_SAVING_TEXT),
      );
    }
    return card;
  };

  /* ---------------- Batch 2：会话保鲜策略 ---------------- */

  /** 立即清掉「每轮无状态」的原地二次确认态与定时器。 */
  const clearStatelessConfirm = (): void => {
    statelessArmedUntil = 0;
    if (statelessConfirmTimer !== null) {
      clearTimeout(statelessConfirmTimer);
      statelessConfirmTimer = null;
    }
  };

  /**
   * 真正提交一次会话保鲜策略切换（乐观更新 + 失败回滚）。
   *
   * 红线：只在人类明确点击（且无状态档已通过 5 秒二次确认）时才发请求，
   * 绝不在任何渲染 / 推送回调里顺手提交。
   */
  const applySessionPolicy = async (next: AcpSessionPolicy): Promise<void> => {
    if (disposed || sessionPolicySaving) return;
    const previous = sessionPolicy;
    if (previous === next) return;
    sessionPolicy = next;
    sessionPolicySaving = true;
    render();
    let failed = false;
    let errorMessage = '';
    try {
      if (!client) {
        failed = true;
      } else {
        const result = await client.setAcpPreferences({ acpSessionPolicy: next });
        if (result.ok !== true) {
          failed = true;
          const rawMessage = String(result.error ?? '').trim();
          // 服务端回英文机器可读文案时统一改用本地化可读提示。
          errorMessage = /[一-龥]/.test(rawMessage) ? rawMessage : '';
        } else {
          sessionPolicy = normalizeAcpSessionPolicy(result.acpSessionPolicy ?? next);
        }
      }
    } catch {
      failed = true;
    }
    if (disposed) return;
    sessionPolicySaving = false;
    if (failed) {
      sessionPolicy = previous;
      toast(errorMessage || CONSOLE_SESSION_POLICY_SAVE_FAILED_TEXT);
    }
    render();
  };

  /**
   * 分段按钮点击入口。
   *
   * - `sticky` / `auto_refresh`：立刻乐观更新并提交；
   * - 从非 `stateless` 点击 `stateless`：**首次点击绝不发请求**，
   *   原地展开 5 秒二次确认警示条；5 秒内再点一次才真正提交。
   */
  const onPickSessionPolicy = (next: AcpSessionPolicy): void => {
    if (disposed || sessionPolicySaving) return;
    const target = normalizeAcpSessionPolicy(next);
    const now = nowMs();
    if (target !== 'stateless') {
      // 切到其它档位：一律取消确认态，绝不让武装窗口跨档位残留。
      if (statelessArmedUntil > 0) {
        clearStatelessConfirm();
        render();
      }
      void applySessionPolicy(target);
      return;
    }
    if (sessionPolicy === 'stateless') return;
    if (statelessArmedUntil > now) {
      // 第 2 击（仍在 5 秒窗口内）：解除确认态并真正提交。
      clearStatelessConfirm();
      void applySessionPolicy('stateless');
      return;
    }
    // 第 1 击：只武装 + 起一个单次超时，绝不下发任何请求。
    statelessArmedUntil = now + CONSOLE_STATELESS_CONFIRM_WINDOW_MS;
    if (statelessConfirmTimer !== null) clearTimeout(statelessConfirmTimer);
    statelessConfirmTimer = setTimeout(() => {
      statelessConfirmTimer = null;
      if (disposed) return;
      statelessArmedUntil = 0;
      if (opened) render();
    }, CONSOLE_STATELESS_CONFIRM_WINDOW_MS);
    render();
    const scrollConfirmIntoView = (): void => {
      try {
        const confirmEl =
          typeof body.querySelector === 'function'
            ? (body.querySelector('[data-confirm-stateless="true"]') as
                | (HTMLElement & { scrollIntoView?: (opts?: ScrollIntoViewOptions) => void })
                | null)
            : null;
        if (confirmEl && typeof confirmEl.scrollIntoView === 'function') {
          confirmEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      } catch {
        // 极简 Fake DOM 环境下跳过滚动。
      }
    };
    scrollConfirmIntoView();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (!disposed && opened && statelessArmedUntil > nowMs()) {
          requestAnimationFrame(() => {
            if (!disposed && opened && statelessArmedUntil > nowMs()) {
              scrollConfirmIntoView();
            }
          });
        }
      });
    }
  };

  const getAutoRefreshDraft = (): AutoRefreshDraftInput => {
    if (autoRefreshDraft) return autoRefreshDraft;
    return {
      byTurns: autoRefreshSaved.byTurns,
      maxTurnsInput: String(autoRefreshSaved.maxTurns),
      byContext: autoRefreshSaved.byContext,
      maxContextKInput: String(Math.round(autoRefreshSaved.maxContextTokens / 1000)),
    };
  };

  const toggleAutoCleanOnDirty = async (next: boolean): Promise<void> => {
    if (disposed || autoCleanSaving || sessionPolicy === 'stateless') return;
    const previous = autoCleanOnDirty;
    if (previous === next) return;
    autoCleanOnDirty = next;
    autoCleanSaving = true;
    render();
    let failed = false;
    let errorMessage = '';
    try {
      if (!client) {
        failed = true;
      } else {
        const result = await client.setAcpPreferences({ acpAutoCleanOnDirty: next });
        if (result.ok !== true) {
          failed = true;
          const rawMessage = String(result.error ?? '').trim();
          errorMessage = /[一-龥]/.test(rawMessage) ? rawMessage : '';
        } else {
          autoCleanOnDirty = result.acpAutoCleanOnDirty === true;
        }
      }
    } catch {
      failed = true;
    }
    if (disposed) return;
    autoCleanSaving = false;
    if (failed) {
      autoCleanOnDirty = previous;
      toast(errorMessage || CONSOLE_AUTO_CLEAN_SAVE_FAILED_TEXT);
    }
    render();
  };

  const saveAutoRefresh = async (): Promise<void> => {
    if (disposed || autoRefreshSaving) return;
    const draft = getAutoRefreshDraft();
    const limit = resolveModelContextLimitTokens(contextUsage, selectedModel);
    const validation = validateAutoRefreshDraft(draft, limit);
    if (!validation.valid || !validation.config) {
      render();
      return;
    }
    autoRefreshSaving = true;
    autoRefreshNotice = null;
    render();
    let failed = false;
    let errorMessage = '';
    try {
      if (!client) {
        failed = true;
      } else {
        const result = await client.setAcpPreferences({ acpAutoRefresh: validation.config });
        if (result.ok !== true) {
          failed = true;
          const rawMessage = String(result.error ?? '').trim();
          errorMessage = /[一-龥]/.test(rawMessage) ? rawMessage : '';
        } else {
          autoRefreshSaved = normalizeAcpAutoRefreshConfig(
            result.acpAutoRefresh ?? validation.config,
          );
          autoRefreshDraft = null;
          autoRefreshDirty = false;
          autoRefreshNotice = { tone: 'ok', text: CONSOLE_AUTO_REFRESH_SAVED_TEXT };
        }
      }
    } catch {
      failed = true;
    }
    if (disposed) return;
    autoRefreshSaving = false;
    if (failed) {
      autoRefreshNotice = {
        tone: 'error',
        text: errorMessage || CONSOLE_AUTO_REFRESH_SAVE_FAILED_TEXT,
      };
      toast(autoRefreshNotice.text);
    }
    render();
  };

  const renderSessionPolicyCard = (): HTMLElement => {
    const { card, content } = sectionCard(CONSOLE_SESSION_POLICY_CARD_TITLE);
    const group = createNode(doc, 'div', 'agy-console-segmented agy-console-policy-group');
    group.setAttribute('role', 'group');
    const COMPACT_POLICY_LABELS: Record<AcpSessionPolicy, string> = {
      sticky: '常规增量',
      auto_refresh: '定期换新',
      stateless: '每轮无状态',
    };
    for (const item of CONSOLE_SESSION_POLICY_LABELS) {
      const active = item.value === sessionPolicy;
      const button = createButton(
        doc,
        'agy-console-segment' + (active ? ' is-active' : ''),
        item.label,
      );
      button.dataset.agyAction = CONSOLE_SESSION_POLICY_ACTION;
      button.dataset.policy = item.value;
      button.dataset.compactText = COMPACT_POLICY_LABELS[item.value];
      button.title = item.label;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.disabled = sessionPolicySaving;
      button.addEventListener('click', () => onPickSessionPolicy(item.value));
      group.append(button);
    }
    content.append(group);
    content.append(
      createNode(
        doc,
        'p',
        'agy-console-option-desc',
        CONSOLE_SESSION_POLICY_DESCRIPTIONS[sessionPolicy],
      ),
    );
    if (sessionPolicySaving) {
      content.append(
        createNode(doc, 'p', 'agy-console-muted', CONSOLE_SESSION_POLICY_SAVING_TEXT),
      );
    }
    // 5 秒原地二次确认风险条：只在等待第 2 击时渲染，绝不使用 window.confirm。
    if (statelessArmedUntil > nowMs()) {
      const confirm = createNode(doc, 'div', 'agy-console-risk-note');
      confirm.setAttribute('data-confirm-stateless', 'true');
      confirm.setAttribute('role', 'alert');
      confirm.append(
        createNode(doc, 'span', 'agy-console-risk-text', CONSOLE_STATELESS_CONFIRM_TEXT),
      );
      content.append(confirm);
    }

    // 定期自动换新设置面板：仅在 `auto_refresh` 模式下展开。
    if (sessionPolicy === 'auto_refresh') {
      const draft = getAutoRefreshDraft();
      const modelLimit = resolveModelContextLimitTokens(contextUsage, selectedModel);
      const initialValidation = validateAutoRefreshDraft(draft, modelLimit);

      const panel = createNode(doc, 'div', 'agy-console-auto-refresh-panel');
      panel.setAttribute('data-auto-refresh-panel', 'true');

      const errorNode = createNode(doc, 'p', 'agy-console-auto-refresh-error');
      errorNode.setAttribute('role', 'alert');
      const warningNode = createNode(doc, 'p', 'agy-console-auto-refresh-warning');
      const saveBtn = createButton(
        doc,
        'agy-console-btn agy-console-btn-primary agy-console-auto-refresh-save',
        autoRefreshSaving ? CONSOLE_AUTO_REFRESH_SAVING_LABEL : CONSOLE_AUTO_REFRESH_SAVE_LABEL,
      );
      saveBtn.dataset.agyAction = CONSOLE_AUTO_REFRESH_SAVE_ACTION;

      const syncValidationUi = (): void => {
        const curDraft = getAutoRefreshDraft();
        const curLimit = resolveModelContextLimitTokens(contextUsage, selectedModel);
        const verdict = validateAutoRefreshDraft(curDraft, curLimit);
        errorNode.textContent = verdict.valid ? '' : verdict.error;
        errorNode.classList.toggle('agy-hidden', verdict.valid || !verdict.error);
        warningNode.textContent = verdict.valid && verdict.warning ? verdict.warning : '';
        warningNode.classList.toggle('agy-hidden', !verdict.valid || !verdict.warning);
        saveBtn.disabled = !verdict.valid || autoRefreshSaving;
      };

      const buildToggleSwitch = (
        id: string,
        labelText: string,
        checked: boolean,
        disabled: boolean,
        onToggle: (next: boolean) => void,
      ): HTMLElement => {
        const switchWrap = createNode(doc, 'label', 'agy-console-switch');
        const checkbox = createNode(doc, 'input', 'agy-console-switch-input');
        checkbox.id = id;
        checkbox.type = 'checkbox';
        checkbox.checked = checked;
        checkbox.disabled = disabled;
        checkbox.setAttribute('aria-label', labelText);
        checkbox.setAttribute('aria-checked', checked ? 'true' : 'false');
        checkbox.dataset.checked = checked ? 'true' : 'false';
        const track = createNode(doc, 'span', 'agy-console-switch-track');
        track.append(createNode(doc, 'i', 'agy-console-switch-knob'));
        checkbox.addEventListener('change', () => {
          onToggle(Boolean(checkbox.checked));
        });
        switchWrap.append(checkbox, track);
        return switchWrap;
      };

      const bar = createNode(doc, 'div', 'agy-console-auto-refresh-bar');

      // 分组 1：按对话轮数换新 + 轮数设置 + 开关
      const turnsItem = createNode(
        doc,
        'div',
        'agy-console-auto-refresh-item' + (!draft.byTurns ? ' is-off' : ''),
      );
      turnsItem.append(
        createNode(doc, 'span', 'agy-console-auto-refresh-label', '按对话轮数换新'),
      );
      const turnsField = createNode(doc, 'div', 'agy-console-auto-refresh-field');
      const turnsInput = createNode(doc, 'input', 'agy-console-auto-refresh-input');
      autoRefreshTurnsInputNode = turnsInput;
      turnsInput.id = CONSOLE_AUTO_REFRESH_MAX_TURNS_ID;
      turnsInput.type = 'number';
      turnsInput.min = String(ACP_AUTO_REFRESH_TURNS_MIN);
      turnsInput.max = String(ACP_AUTO_REFRESH_TURNS_MAX);
      turnsInput.step = '1';
      turnsInput.value = String(draft.maxTurnsInput);
      turnsInput.disabled = autoRefreshSaving || !draft.byTurns;
      turnsInput.addEventListener('input', () => {
        const base = getAutoRefreshDraft();
        autoRefreshDraft = { ...base, maxTurnsInput: turnsInput.value };
        autoRefreshDirty = true;
        autoRefreshNotice = null;
        syncValidationUi();
      });
      turnsField.append(turnsInput, createNode(doc, 'span', 'agy-console-auto-refresh-unit', '轮'));
      const turnsSwitch = buildToggleSwitch(
        CONSOLE_AUTO_REFRESH_BY_TURNS_ID,
        '按对话轮数换新',
        draft.byTurns,
        autoRefreshSaving,
        (next) => {
          const base = getAutoRefreshDraft();
          autoRefreshDraft = { ...base, byTurns: next };
          autoRefreshDirty = true;
          autoRefreshNotice = null;
          render();
        },
      );
      turnsItem.append(turnsField, turnsSwitch);

      const sep = createNode(doc, 'span', 'agy-console-auto-refresh-sep');
      sep.setAttribute('aria-hidden', 'true');

      // 分组 2：按上下文占用换新 + Token 量设置 + 开关
      const ctxItem = createNode(
        doc,
        'div',
        'agy-console-auto-refresh-item' + (!draft.byContext ? ' is-off' : ''),
      );
      ctxItem.append(
        createNode(doc, 'span', 'agy-console-auto-refresh-label', '按上下文占用换新'),
      );
      const ctxField = createNode(doc, 'div', 'agy-console-auto-refresh-field');
      const ctxInput = createNode(
        doc,
        'input',
        'agy-console-auto-refresh-input agy-console-auto-refresh-input-ctx',
      );
      autoRefreshContextInputNode = ctxInput;
      ctxInput.id = CONSOLE_AUTO_REFRESH_MAX_CONTEXT_K_ID;
      ctxInput.type = 'number';
      ctxInput.min = '10';
      ctxInput.max = '1000';
      ctxInput.step = '10';
      ctxInput.value = String(draft.maxContextKInput);
      ctxInput.disabled = autoRefreshSaving || !draft.byContext;
      ctxInput.addEventListener('input', () => {
        const base = getAutoRefreshDraft();
        autoRefreshDraft = { ...base, maxContextKInput: ctxInput.value };
        autoRefreshDirty = true;
        autoRefreshNotice = null;
        syncValidationUi();
      });
      ctxField.append(ctxInput, createNode(doc, 'span', 'agy-console-auto-refresh-unit', 'K Token'));
      const ctxSwitch = buildToggleSwitch(
        CONSOLE_AUTO_REFRESH_BY_CONTEXT_ID,
        '按上下文占用换新',
        draft.byContext,
        autoRefreshSaving,
        (next) => {
          const base = getAutoRefreshDraft();
          autoRefreshDraft = { ...base, byContext: next };
          autoRefreshDirty = true;
          autoRefreshNotice = null;
          render();
        },
      );
      ctxItem.append(ctxField, ctxSwitch);

      // 初始化校验状态
      errorNode.textContent = initialValidation.valid ? '' : initialValidation.error;
      errorNode.classList.toggle('agy-hidden', initialValidation.valid || !initialValidation.error);
      warningNode.textContent =
        initialValidation.valid && initialValidation.warning ? initialValidation.warning : '';
      warningNode.classList.toggle(
        'agy-hidden',
        !initialValidation.valid || !initialValidation.warning,
      );
      saveBtn.disabled = !initialValidation.valid || autoRefreshSaving;
      saveBtn.addEventListener('click', () => {
        void saveAutoRefresh();
      });

      bar.append(turnsItem, sep, ctxItem, saveBtn);
      panel.append(bar);

      if (sessionTurnCount > 0 || autoRefreshNotice) {
        const metaRow = createNode(doc, 'div', 'agy-console-auto-refresh-meta');
        if (sessionTurnCount > 0) {
          metaRow.append(
            createNode(
              doc,
              'span',
              'agy-console-muted agy-console-auto-refresh-progress',
              '当前会话已累计 ' + String(sessionTurnCount) + ' 轮',
            ),
          );
        }
        if (autoRefreshNotice) {
          metaRow.append(
            createNode(
              doc,
              'span',
              autoRefreshNotice.tone === 'error'
                ? 'agy-console-auto-refresh-error'
                : 'agy-console-auto-refresh-ok',
              autoRefreshNotice.text,
            ),
          );
        }
        panel.append(metaRow);
      }

      panel.append(errorNode, warningNode);
      content.append(panel);
    }

    // 独立「大改自动洗白」开关（与会话保鲜策略正交，stateless 下自动禁用）
    content.append(createNode(doc, 'div', 'agy-console-card-divider'));
    const isStateless = sessionPolicy === 'stateless';
    const cleanRow = createNode(
      doc,
      'div',
      'agy-console-option-row' + (isStateless ? ' is-disabled' : ''),
    );
    cleanRow.setAttribute('data-auto-clean-row', 'true');
    const cleanTextWrap = createNode(doc, 'div', 'agy-console-option-text');
    cleanTextWrap.append(
      createNode(doc, 'span', 'agy-console-option-title', CONSOLE_AUTO_CLEAN_TITLE),
      createNode(
        doc,
        'p',
        'agy-console-option-desc',
        isStateless ? CONSOLE_AUTO_CLEAN_STATELESS_DESC : CONSOLE_AUTO_CLEAN_DESCRIPTION,
      ),
    );
    const cleanSwitchWrap = createNode(doc, 'label', 'agy-console-switch');
    const cleanToggle = createNode(doc, 'input', 'agy-console-switch-input');
    cleanToggle.id = CONSOLE_AUTO_CLEAN_TOGGLE_ID;
    cleanToggle.type = 'checkbox';
    cleanToggle.checked = autoCleanOnDirty;
    cleanToggle.disabled = isStateless || autoCleanSaving;
    cleanToggle.setAttribute('aria-label', CONSOLE_AUTO_CLEAN_TITLE);
    cleanToggle.setAttribute('aria-checked', autoCleanOnDirty ? 'true' : 'false');
    cleanToggle.dataset.checked = autoCleanOnDirty ? 'true' : 'false';
    const cleanTrack = createNode(doc, 'span', 'agy-console-switch-track');
    cleanTrack.append(createNode(doc, 'i', 'agy-console-switch-knob'));
    cleanToggle.addEventListener('change', () => {
      if (sessionPolicy === 'stateless') return;
      void toggleAutoCleanOnDirty(!autoCleanOnDirty);
    });
    cleanSwitchWrap.append(cleanToggle, cleanTrack);
    cleanRow.append(cleanTextWrap, cleanSwitchWrap);
    content.append(cleanRow);

    return card;
  };

  /* ---------------- Batch 2：长对话预设保活 ---------------- */

  /** 按当前模式与草稿值渲染多行文本框 / 间隔输入框 / 说明（含编辑保护）。 */
  const enterKeepAliveDraft = (patch: Partial<AcpKeepAliveConfig>): void => {
    const base = currentKeepAlive();
    keepAliveDraft = normalizeAcpKeepAliveConfig({ ...base, ...patch });
    keepAliveNotice = null;
  };


  /**
   * 点击保活三档分段按钮。
   *
   * - `off`：保持用户已填过的 `customText`，直接保存（不清空草稿）；
   * - `custom` / `full_preset`：只更新本地草稿并展开对应输入区，
   *   由「保存保活设置」按钮显式提交（切入时给出建议间隔）。
   */
  const onPickKeepAliveMode = (next: AcpKeepAliveMode): void => {
    if (disposed || keepAliveSaving) return;
    const mode: AcpKeepAliveMode =
      next === 'custom' || next === 'full_preset' ? next : 'off';
    const base = currentKeepAlive();
    if (mode === 'off') {
      // 关闭：直接保存，且保留已填过的 customText 方便日后切回。
      keepAliveDraft = null;
      keepAliveEditing = false;
      void saveKeepAlive({ ...base, mode: 'off' });
      return;
    }
    if (base.mode === mode) return;
    // 已有自定义间隔则保留，未动过才给建议值。
    const customised =
      base.intervalTurns !== ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS &&
      base.intervalTurns > 0;
    const suggested =
      mode === 'custom'
        ? CONSOLE_KEEP_ALIVE_CUSTOM_SUGGEST_INTERVAL
        : CONSOLE_KEEP_ALIVE_FULL_PRESET_SUGGEST_INTERVAL;
    keepAliveDraft = normalizeAcpKeepAliveConfig({
      ...base,
      mode,
      intervalTurns: customised ? base.intervalTurns : suggested,
    });
    keepAliveNotice = null;
    render();
  };

  /**
   * 提交一次保活配置（显式点击「保存保活设置」或点击「关闭」档）。
   *
   * @param config 本次要提交的保活配置。
   * @param feedback `true`（缺省）时按人类点击的常规口径渲染轻反馈与 toast；
   *   内部流程（例如「⚡ 立刻保活」的草稿自动保存）传 `false`，
   *   由调用方自己决定提示文案，避免把「已保存」误报成预约结果。
   * @returns 是否保存成功（`true` 表示服务端回执已落定本地配置）。
   *
   * 失败一律回到原状态并给出可读提示，绝不留下与服务端不一致的幻觉状态。
   */
  const saveKeepAlive = async (
    config: AcpKeepAliveConfig,
    feedback = true,
  ): Promise<boolean> => {
    if (disposed || keepAliveSaving) return false;
    const previous = keepAliveSaved;
    const next = normalizeAcpKeepAliveConfig(config);
    keepAliveSaving = true;
    keepAliveNotice = null;
    render();
    let failed = false;
    let errorMessage = '';
    try {
      if (!client) {
        failed = true;
      } else {
        const result = await client.setAcpPreferences({ acpKeepAlive: next });
        if (result.ok !== true) {
          failed = true;
          const rawMessage = String(result.error ?? '').trim();
          errorMessage = /[一-龥]/.test(rawMessage) ? rawMessage : '';
        } else {
          keepAliveSaved = normalizeAcpKeepAliveConfig(result.acpKeepAlive ?? next);
        }
      }
    } catch {
      failed = true;
    }
    if (disposed) return false;
    keepAliveSaving = false;
    if (failed) {
      // 失败：回滚服务端已生效配置，但**保留本次尝试的内容为草稿**，
      // 绝不让人类刚输入的多行文本随一次失败悄悄蒸发。
      keepAliveSaved = previous;
      keepAliveDraft = next;
      if (feedback) {
        keepAliveNotice = {
          tone: 'error',
          text: errorMessage || CONSOLE_KEEP_ALIVE_SAVE_FAILED_TEXT,
        };
        toast(keepAliveNotice.text);
        render();
      }
      return false;
    }
    // 保存成功：清空草稿（以服务端回执为准）。
    keepAliveDraft = null;
    keepAliveEditing = false;
    if (feedback) {
      // 显式保存才给「已保存」轻反馈；内部自动保存交由调用方提示。
      keepAliveNotice = { tone: 'ok', text: CONSOLE_KEEP_ALIVE_SAVED_TEXT };
      render();
    }
    return true;
  };

  /* ---------------- ⚡ 立刻保活（一次性下轮保活）交互流 ---------------- */

  /** 当前草稿与已保存配置是否存在未保存差异（决定是否需要先自动保存）。 */
  const hasUnsavedKeepAliveDraft = (): boolean =>
    !keepAliveConfigsEqual(currentKeepAlive(), keepAliveSaved);

  /**
   * 直接落一次轻反馈（写进卡片正文 + 走同一条 toast 通道）。
   *
   * 红线：绝不使用 `window.alert/confirm/prompt`，全部走 `textContent`。
   */
  const setKeepAliveNowNotice = (tone: 'ok' | 'error', text: string): void => {
    keepAliveNowNotice = { tone, text };
  };

  /** 读取当前的一次性轻反馈（走函数读取可避免控制流分析把变量收窄成 never）。 */
  const keepAliveNowNoticeState = (): { tone: 'ok' | 'error'; text: string } | null =>
    keepAliveNowNotice;

  /**
   * 自动保存当前保活草稿（仅在有未保存差异时触发）。
   *
   * 直接复用既有的 {@link saveKeepAlive}（`feedback = false`）：保存成功的草稿
   * 落定、失败回滚与草稿保留等语义全部与人类显式点击「保存保活设置」逐字一致。
   *
   * @returns `true` 表示草稿与已保存配置一致（无需保存 / 保存成功），可以继续预约。
   */
  const autoSaveKeepAliveDraft = async (): Promise<boolean> => {
    if (!hasUnsavedKeepAliveDraft()) return true;
    if (!client) {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_SAVE_FAILED_TEXT);
      return false;
    }
    const saved = await saveKeepAlive(currentKeepAlive(), false);
    if (disposed) return false;
    if (!saved) {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_SAVE_FAILED_TEXT);
    }
    return saved;
  };

  /** 取消已预约的「下一轮立刻保活」。 */
  const cancelKeepAliveNow = async (): Promise<void> => {
    if (!client && typeof options.triggerAcpKeepAliveNow !== 'function') {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_CANCEL_FAILED_TEXT);
      render();
      return;
    }
    keepAliveNowBusy = true;
    keepAliveNowNotice = null;
    render();
    let response: AcpKeepAliveNowResponse | null = null;
    let thrown = false;
    try {
      const chatKey = resolveKeepAliveChatKey();
      response = await requestKeepAliveNow({
        ...(chatKey ? { chatKey } : {}),
        cancel: true,
      });
    } catch {
      thrown = true;
    }
    if (disposed) return;
    keepAliveNowBusy = false;
    // 取消一旦被服务端确认（或本来就是未预约），预约态必须立刻归零。
    if (!thrown && response && response.ok === true) {
      keepAlivePendingOnce = response.pending === true;
      setKeepAliveNowNotice('ok', CONSOLE_KEEP_ALIVE_NOW_CANCELLED_NOTICE);
      render();
      return;
    }
    const text = pickKeepAliveNowErrorText(
      response,
      CONSOLE_KEEP_ALIVE_NOW_CANCEL_FAILED_TEXT,
    );
    setKeepAliveNowNotice('error', text);
    render();
    toast(text);
  };

  /**
   * 预约「下一轮立刻保活」。
   *
   * 完整交互流（零 `window.alert/confirm/prompt`）：
   * 1. `custom` 档文本为空 → 就地阻断，绝不发任何网络请求；
   * 2. 草稿未保存 → 先自动保存，失败即中止；
   * 3. `off` 档 → 附带 `modeOverride: 'full_preset'` 做一次性救援，
   *    **绝不把定期保活模式改成开启**；
   * 4. 成功后乐观更新 `keepAlivePendingOnce = true` 并切高亮态，
   *    失败则回滚可点击态并回显脱敏错误。
   */
  const armKeepAliveNow = async (): Promise<void> => {
    const draft = currentKeepAlive();
    // 1) 空文本硬阻断：一个字节都不发出去。
    if (draft.mode === 'custom' && draft.customText.trim() === '') {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_EMPTY_CUSTOM_TEXT);
      render();
      return;
    }
    if (!client && typeof options.triggerAcpKeepAliveNow !== 'function') {
      setKeepAliveNowNotice('error', CONSOLE_KEEP_ALIVE_NOW_FAILED_TEXT);
      render();
      return;
    }
    keepAliveNowBusy = true;
    keepAliveNowNotice = null;
    render();

    // 2) 未保存草稿：先自动保存一次完整配置，失败则中止预约。
    const saved = await autoSaveKeepAliveDraft();
    if (disposed) return;
    if (!saved) {
      keepAliveNowBusy = false;
      // autoSaveKeepAliveDraft 已经把可读失败原因写进卡片轻反馈，
      // 这里只负责恢复按钮可点击态并同步一条 toast。
      const current = keepAliveNowNoticeState();
      const text = current?.text ?? CONSOLE_KEEP_ALIVE_NOW_SAVE_FAILED_TEXT;
      setKeepAliveNowNotice('error', text);
      render();
      toast(text);
      return;
    }

    // 3) 真正发起预约（`off` 档走一次性 full_preset 救援）。
    const chatKey = resolveKeepAliveChatKey();
    const request: AcpKeepAliveNowRequest = {
      ...(chatKey ? { chatKey } : {}),
      ...(draft.mode === 'off' ? { modeOverride: 'full_preset' as const } : {}),
    };
    let response: AcpKeepAliveNowResponse | null = null;
    let thrown = false;
    try {
      response = await requestKeepAliveNow(request);
    } catch {
      thrown = true;
    }
    if (disposed) return;
    keepAliveNowBusy = false;

    const ok = !thrown && response !== null && response.ok === true;
    if (ok) {
      keepAlivePendingOnce = response!.pending === true;
      setKeepAliveNowNotice(
        'ok',
        response!.pending === true
          ? CONSOLE_KEEP_ALIVE_NOW_PENDING_NOTICE
          : CONSOLE_KEEP_ALIVE_NOW_CANCELLED_NOTICE,
      );
      render();
      return;
    }
    // 失败：预约态绝不乐观点亮，按钮恢复可点击态并回显脱敏错误。
    const text = pickKeepAliveNowErrorText(response, CONSOLE_KEEP_ALIVE_NOW_FAILED_TEXT);
    setKeepAliveNowNotice('error', text);
    render();
    toast(text);
  };

  /** 「⚡ 立刻保活」按钮点击入口：已预约即取消，未预约即预约。 */
  const onKeepAliveNowClick = (): void => {
    if (disposed || keepAliveNowBusy || keepAliveSaving) return;
    if (keepAlivePendingOnce) {
      void cancelKeepAliveNow();
      return;
    }
    void armKeepAliveNow();
  };

  /* ---------------- 运行节点管理（Level-2 子视图与内置弹窗） ---------------- */

  const clearNodeDeleteArm = (): void => {
    nodeDeleteArmedId = '';
    nodeDeleteArmedUntil = 0;
    if (nodeDeleteConfirmTimer !== null) {
      clearTimeout(nodeDeleteConfirmTimer);
      nodeDeleteConfirmTimer = null;
    }
  };

  const clearNodeExportPairingArm = (): void => {
    nodeExportPairingArmedUntil = 0;
    if (nodeExportPairingConfirmTimer !== null) {
      clearTimeout(nodeExportPairingConfirmTimer);
      nodeExportPairingConfirmTimer = null;
    }
  };

  /** 只原地更新「导出配对串」按钮文案与确认态，绝不重建弹窗 DOM（避免闪烁与吞点击）。 */
  const paintNodeExportPairingButton = (): void => {
    const current = now();
    if (nodeExportPairingArmedUntil > 0 && current >= nodeExportPairingArmedUntil) {
      clearNodeExportPairingArm();
    }
    const dialog = nodeDialog;
    if (nodeExportPairingButton && dialog && dialog.mode === 'edit' && dialog.nodeId) {
      const exportArmed = !dialog.exportingPairing && nodeExportPairingArmedUntil > current;
      const exportRemainSec = exportArmed
        ? Math.max(1, Math.ceil((nodeExportPairingArmedUntil - current) / 1000))
        : 0;
      nodeExportPairingButton.textContent = dialog.exportingPairing
        ? CONSOLE_NODES_EXPORT_PAIRING_BUSY_TEXT
        : exportArmed
          ? CONSOLE_NODES_EXPORT_PAIRING_ARMED_TEXT + '(' + String(exportRemainSec) + 's)'
          : CONSOLE_NODES_EXPORT_PAIRING_TEXT;
      nodeExportPairingButton.dataset.armed = exportArmed ? 'true' : 'false';
      nodeExportPairingButton.className =
        'agy-console-btn agy-console-node-pairing-export-btn' + (exportArmed ? ' is-armed' : '');
      nodeExportPairingButton.disabled = dialog.exportingPairing || dialog.saving;
    }
    scheduleNodeExportPairingTick();
  };

  const scheduleNodeExportPairingTick = (): void => {
    if (nodeExportPairingConfirmTimer !== null) {
      clearTimeout(nodeExportPairingConfirmTimer);
      nodeExportPairingConfirmTimer = null;
    }
    if (disposed || !nodeDialog || nodeExportPairingArmedUntil === 0) return;
    if (now() >= nodeExportPairingArmedUntil) {
      clearNodeExportPairingArm();
      return;
    }
    nodeExportPairingConfirmTimer = setTimeout(() => {
      nodeExportPairingConfirmTimer = null;
      if (disposed) return;
      paintNodeExportPairingButton();
    }, 250);
  };

  /** 只原地更新「删除远端节点」按钮文案与确认态，绝不重建列表 DOM（避免闪烁与吞点击）。 */
  const paintNodeDeleteButtons = (): void => {
    const current = now();
    if (nodeDeleteArmedId && current >= nodeDeleteArmedUntil) {
      clearNodeDeleteArm();
    }
    for (const [id, button] of nodeDeleteButtons) {
      const armed = nodeDeleteArmedId === id && nodeDeleteArmedUntil > current;
      const remainSec = armed
        ? Math.max(1, Math.ceil((nodeDeleteArmedUntil - current) / 1000))
        : 0;
      button.textContent = armed
        ? CONSOLE_NODES_DELETE_ARMED_TEXT + '(' + String(remainSec) + 's)'
        : '删除';
      button.dataset.armed = armed ? 'true' : 'false';
    }
    scheduleNodeDeleteTick();
  };

  const scheduleNodeDeleteTick = (): void => {
    if (nodeDeleteConfirmTimer !== null) {
      clearTimeout(nodeDeleteConfirmTimer);
      nodeDeleteConfirmTimer = null;
    }
    if (disposed || !nodeDeleteArmedId || nodeDeleteArmedUntil === 0) return;
    if (now() >= nodeDeleteArmedUntil) {
      clearNodeDeleteArm();
      return;
    }
    nodeDeleteConfirmTimer = setTimeout(() => {
      nodeDeleteConfirmTimer = null;
      if (disposed) return;
      paintNodeDeleteButtons();
    }, 250);
  };

  // 节点列表、登录状态、宿主补丁和显式激活都可能改变当前节点。
  function syncNodeContext(previous: UsageIdentity, backendScope = ''): void {
    if (nodesLoaded) {
      const { valid, fallback } = usageScopes();
      if (!usageNodeScopeTouched && valid.has(backendScope)) usageNodeScope = backendScope;
      else if (!valid.has(usageNodeScope)) usageNodeScope = fallback;
    } else if (!localNode && !activeNodeId && usageNodeScope === USAGE_NODE_SCOPE_ACTIVE) {
      usageNodeScope = USAGE_NODE_SCOPE_ALL;
    }
    if (usageNodeScope !== previous.nodeScope) writeUsageNodeScopeToStorage(usageNodeScope);
    if (previous.activeNodeId !== activeNodeId) invalidatePromptLayers();
    if (!currentUsage(previous)) {
      if (usageNodeScope !== previous.nodeScope || usageNodeScope === USAGE_NODE_SCOPE_ACTIVE) {
        detailsChatFilter = '';
      }
      resetUsageCache();
      if (opened && activeTab === 'usage') void loadUsage(period);
      if (opened && activeTab === 'details') void loadDetails(detailsPeriod);
    }
  }

  const applyNodesState = (state: AcpNodesStateResponse | null | undefined): void => {
    if (!state) return;
    const previous = usageIdentity();
    const requestedId = typeof state.activeNodeId === 'string' ? state.activeNodeId.trim() : LOCAL_NODE_ID;
    const nextId = !localNode && requestedId === LOCAL_NODE_ID ? '' : requestedId;
    if (nextId !== activeNodeId) resetNodeLogin();
    activeNodeId = nextId;
    activeNodeType =
      nextId !== '' && state.activeNodeType === 'remote' ? 'remote' : 'local';
    activeNodeName =
      String(state.activeNodeName ?? '').trim() ||
      (nextId === '' ? '未选择节点' : activeNodeType === 'local' ? '本地节点' : activeNodeId);
    if (state.localAccountEmail !== undefined) localAccountEmail = state.localAccountEmail;
    localNodeAvailable = localNode && state.localAvailable !== false;
    localNodeUnavailableReason = String(state.localUnavailableReason ?? '').trim();
    noAvailableNodes = state.noAvailableNodes === true;
    remoteNodes = Array.isArray(state.remoteNodes)
      ? state.remoteNodes.filter(node => localNode || node.id !== LOCAL_NODE_ID) : [];
    if (!localNode) noAvailableNodes = remoteNodes.length === 0;
    activeNodeAvailable =
      typeof state.activeNodeAvailable === 'boolean'
        ? state.activeNodeAvailable
        : nextId === ''
          ? false
          : nextId === LOCAL_NODE_ID
            ? localNodeAvailable
            : remoteNodes.some((item) => item.id === nextId);
    if (!localNode && !nextId) activeNodeAvailable = false;
    remoteNodeCountHint = remoteNodes.length;
    nodesLoaded = true;

    syncNodeContext(previous, String(state.usageNodeScope ?? '').trim());
  };

  const loadNodes = async (): Promise<void> => {
    if (disposed || !client?.getAcpNodes || nodesLoading) return;
    nodesLoading = true;
    try {
      const response = await client.getAcpNodes();
      if (disposed) return;
      if (response.ok) {
        multiUserUnsupported = false;
        applyNodesState(response);
      } else if (response.errorType === 'multi_user_unsupported') {
        multiUserUnsupported = true;
      }
    } catch {
      // 节点列表拉取失败静默保留既有状态。
    } finally {
      nodesLoading = false;
      if (!disposed && opened) {
        render();
      }
    }
  };

  const formatNodeTestStatusText = (result: AcpNodeTestResponse): string => {
    if (result.ok && result.reachable) {
      const parts: string[] = ['在线'];
      if (typeof result.latencyMs === 'number' && Number.isFinite(result.latencyMs)) {
        parts.push(String(Math.max(0, Math.trunc(result.latencyMs))) + 'ms');
      }
      if (result.authState === 'authenticated') parts.push('已登录');
      else if (result.authState === 'unauthenticated') parts.push('未登录');
      if (typeof result.protocolVersion === 'number') {
        parts.push('协议 v' + String(result.protocolVersion));
      }
      if (result.nodeVersion) parts.push('v' + result.nodeVersion);
      return parts.join(' · ');
    }
    if (result.errorCode === 'REMOTE_NODE_VERSION_MISMATCH') {
      const localProto = result.localProtocolVersion ?? REMOTE_NODE_PROTOCOL_VERSION;
      const remoteProto = result.protocolVersion;
      const versionDesc =
        typeof remoteProto === 'number'
          ? '本地协议 v' + String(localProto) + ' 与远端不兼容（远端 v' + String(remoteProto) + '）'
          : '本地协议 v' + String(localProto) + ' 与远端不兼容';
      return versionDesc + '，请在远端执行 setup-linux.sh --mode node --update';
    }
    if (result.explanation) return result.explanation;
    if (result.error) return result.error;
    if (result.errorCode) return '连接失败（' + result.errorCode + '）';
    return '连接失败';
  };

  const syncNodeVersions = (nodeId: string, result: AcpNodeTestResponse): void => {
    const info = versions.get(nodeId) ?? {};
    if (result.updateMode) info.updateMode = result.updateMode;
    if (result.platform) info.platform = result.platform;
    const version = result.pluginVersion || result.nodeVersion;
    if (version) info.currentVersion = version;
    if (result.commit) info.currentCommit = result.commit;
    if (result.agyVersion) info.agyVersion = result.agyVersion;
    if (result.agyOutdated !== undefined) info.agyOutdated = result.agyOutdated;
    versions.set(nodeId, info);
  };

  const handleTestNodeById = async (nodeId: string): Promise<void> => {
    if (disposed || !client?.testAcpNode || nodeTestBusyIds.has(nodeId)) return;
    nodeTestBusyIds.add(nodeId);
    render();
    try {
      const result = await client.testAcpNode(nodeId);
      if (disposed) return;
      nodeTestResults.set(nodeId, result);
      if (result.ok) {
        notices.delete(nodeId);
        syncNodeVersions(nodeId, result);
      }
      const node = remoteNodes.find(item => item.id === nodeId);
      if (node && result.ok) {
        if (result.authState === 'unauthenticated') delete node.lastKnownEmail;
        else if (result.accountEmail) node.lastKnownEmail = result.accountEmail;
      }
      if (nodeId === LOCAL_NODE_ID) {
        localNodeAvailable = localNode && result.ok;
        noAvailableNodes = !localNodeAvailable && remoteNodes.length === 0;
      }
    } catch {
      if (!disposed) {
        nodeTestResults.set(nodeId, {
          ok: false,
          reachable: false,
          errorCode: 'REMOTE_NODE_UNREACHABLE',
          error: '节点连接测试失败。',
        });
      }
    } finally {
      nodeTestBusyIds.delete(nodeId);
      if (!disposed && opened) render();
    }
  };

  const handleActivateNode = async (nodeId: string, displayName: string): Promise<void> => {
    if (disposed || !client?.activateAcpNode || nodeSwitchBusyId) return;
    nodeSwitchBusyId = nodeId;
    nodesNotice = null;
    render();
    try {
      const res: AcpNodeActivateResponse = await client.activateAcpNode(nodeId);
      if (disposed) return;
      if (res.busy || res.errorCode === 'REMOTE_NODE_SWITCH_BUSY') {
        nodesNotice = { tone: 'error', text: CONSOLE_NODES_SWITCH_BUSY_TEXT };
        return;
      }
      if (!res.ok) {
        nodesNotice = {
          tone: 'error',
          text: res.error || '切换运行节点失败，请稍后重试。',
        };
        return;
      }
      resetNodeLogin();
      const previous = usageIdentity();
      activeNodeId = res.activeNodeId || nodeId;
      syncNodeContext(previous);
      activeNodeName = res.activeNodeName || displayName;
      activeNodeType = res.activeNodeType === 'remote' ? 'remote' : 'local';
      activeNodeAvailable = true;
      noAvailableNodes = false;
      // 切换活跃节点后清空上一节点的过期额度显示，待用户按需手动刷新。
      quota = null;
      const msg =
        '已切换至 ' +
        activeNodeName +
        '，下一轮将在目标节点重建上下文（首轮前缀缓存会重算一次）';
      nodesNotice = { tone: 'ok', text: msg };
      toast(msg);
      try {
        void options.onNodeActivated?.(activeNodeId);
      } catch {
        // 回调异常不影响节点激活成功态。
      }
      void loadAuthStatus();
    } catch {
      if (!disposed) {
        nodesNotice = { tone: 'error', text: '切换运行节点失败，请检查网络连接。' };
      }
    } finally {
      nodeSwitchBusyId = '';
      if (!disposed && opened) render();
    }
  };

  const handleDeleteRemoteNode = async (nodeId: string): Promise<void> => {
    if (disposed || !client?.deleteAcpNode) return;
    const current = now();
    if (nodeDeleteArmedId !== nodeId || current >= nodeDeleteArmedUntil) {
      nodeDeleteArmedId = nodeId;
      nodeDeleteArmedUntil = current + CONSOLE_CONFIRM_WINDOW_MS;
      paintNodeDeleteButtons();
      return;
    }
    clearNodeDeleteArm();
    nodesNotice = null;
    render();
    try {
      const res = await client.deleteAcpNode(nodeId);
      if (disposed) return;
      if (!res.ok) {
        nodesNotice = { tone: 'error', text: res.error || '删除远端节点失败。' };
        render();
        return;
      }
      nodeTestResults.delete(nodeId);
      applyNodesState(res);
      nodesNotice = { tone: 'ok', text: '已删除远端节点。' };
      render();
    } catch {
      if (!disposed) {
        nodesNotice = { tone: 'error', text: '删除远端节点失败，请稍后重试。' };
        render();
      }
    }
  };

  const REMOTE_LOGIN_COMMAND = 'agy acp --login';
  const PAIRING_ERROR_SAFE_HINT = '配对串格式无效或已损坏，请重新完整复制节点配对串。';

  const copyTextSafe = async (text: string): Promise<boolean> => {
    try {
      const nav = doc.defaultView?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
      if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
        await nav.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to execCommand fallback
    }
    try {
      const textarea = doc.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      doc.body.appendChild(textarea);
      textarea.select();
      const ok = typeof doc.execCommand === 'function' ? doc.execCommand('copy') : false;
      doc.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  };

  const createRemoteLoginGuide = (): HTMLElement => {
    const box = createNode(doc, 'div', 'agy-console-node-login-guide');
    box.dataset.agyRemoteLoginGuide = 'true';

    const hint = createNode(
      doc,
      'span',
      'agy-console-node-login-hint',
      '远端节点尚未登录，请在远端主机终端执行登录：',
    );
    const cmdCode = createNode(doc, 'code', 'agy-console-node-login-cmd', REMOTE_LOGIN_COMMAND);
    const copyBtn = createButton(
      doc,
      'agy-console-btn agy-console-copy-cmd-btn',
      '复制远端登录命令',
    );
    copyBtn.dataset.agyAction = 'copy-remote-login-cmd';

    const feedback = createNode(doc, 'span', 'agy-console-copy-cmd-feedback');
    feedback.dataset.agyCopyFeedback = 'true';
    feedback.setAttribute('aria-live', 'polite');

    copyBtn.addEventListener('click', () => {
      void copyTextSafe(REMOTE_LOGIN_COMMAND).then((copied) => {
        if (disposed) return;
        feedback.textContent = copied
          ? '已复制：' + REMOTE_LOGIN_COMMAND
          : '复制失败，请手动执行：' + REMOTE_LOGIN_COMMAND;
      });
    });

    box.append(hint, cmdCode, copyBtn, feedback);
    return box;
  };

  const openNodeDialog = (mode: 'add' | 'edit', item?: AcpRemoteNodePublicItem): void => {
    if (disposed) return;
    clearNodeDeleteArm();
    clearNodeExportPairingArm();
    nodeDialog = {
      mode,
      nodeId: mode === 'edit' && item ? item.id : '',
      pairingUri: '',
      pairingError: '',
      note: item?.note ?? '',
      name: mode === 'edit' && item ? item.name : '',
      endpoint: mode === 'edit' && item ? item.endpoint : '',
      secret: '',
      tlsCaPath: mode === 'edit' && item?.tlsCaPath ? item.tlsCaPath : '',
      tlsCaPem: '',
      tlsCaPemTouched: false,
      allowInsecurePublicHttp: mode === 'edit' && item?.allowInsecurePublicHttp === true,
      saving: false,
      testing: false,
      exportingPairing: false,
      exportPairingNotice: null,
      exportedPairingFallbackUri: '',
      error: '',
      testResult: null,
    };
    markNodeDialogDirty();
    render();
  };

  const handleExportNodePairing = async (): Promise<void> => {
    if (
      disposed ||
      !pairingExport ||
      !nodeDialog ||
      nodeDialog.mode !== 'edit' ||
      !nodeDialog.nodeId ||
      nodeDialog.exportingPairing ||
      nodeDialog.saving
    ) {
      return;
    }
    const currentNow = now();
    if (nodeExportPairingArmedUntil <= currentNow) {
      nodeExportPairingArmedUntil = currentNow + 5000;
      paintNodeExportPairingButton();
      return;
    }
    clearNodeExportPairingArm();
    if (!client?.exportAcpNodePairing) {
      nodeDialog.exportPairingNotice = {
        tone: 'error',
        text: CONSOLE_NODES_EXPORT_PAIRING_FAILED_TEXT,
      };
      markNodeDialogDirty();
      render();
      return;
    }
    const targetNodeId = nodeDialog.nodeId;
    nodeDialog.exportingPairing = true;
    nodeDialog.exportPairingNotice = null;
    nodeDialog.exportedPairingFallbackUri = '';
    markNodeDialogDirty();
    render();
    try {
      const res = await client.exportAcpNodePairing(targetNodeId);
      if (disposed || !nodeDialog || nodeDialog.mode !== 'edit' || nodeDialog.nodeId !== targetNodeId) {
        return;
      }
      nodeDialog.exportingPairing = false;
      if (!res?.ok || !res.pairingUri) {
        nodeDialog.exportPairingNotice = {
          tone: 'error',
          text: res?.error || CONSOLE_NODES_EXPORT_PAIRING_FAILED_TEXT,
        };
        markNodeDialogDirty();
        render();
        return;
      }
      const copied = await copyTextSafe(res.pairingUri);
      if (disposed || !nodeDialog || nodeDialog.mode !== 'edit' || nodeDialog.nodeId !== targetNodeId) {
        return;
      }
      if (copied) {
        nodeDialog.exportedPairingFallbackUri = '';
        nodeDialog.exportPairingNotice = {
          tone: 'ok',
          text: CONSOLE_NODES_EXPORT_PAIRING_COPIED_TEXT,
        };
        toast(CONSOLE_NODES_EXPORT_PAIRING_COPIED_TEXT);
        markNodeDialogDirty();
        render();
      } else {
        nodeDialog.exportedPairingFallbackUri = res.pairingUri;
        nodeDialog.exportPairingNotice = {
          tone: 'ok',
          text: CONSOLE_NODES_EXPORT_PAIRING_FALLBACK_HINT,
        };
        markNodeDialogDirty();
        render();
      }
    } catch {
      if (disposed || !nodeDialog || nodeDialog.mode !== 'edit' || nodeDialog.nodeId !== targetNodeId) {
        return;
      }
      nodeDialog.exportingPairing = false;
      nodeDialog.exportedPairingFallbackUri = '';
      nodeDialog.exportPairingNotice = {
        tone: 'error',
        text: CONSOLE_NODES_EXPORT_PAIRING_FAILED_TEXT,
      };
      markNodeDialogDirty();
      render();
    }
  };

  const testNodeDialogDraft = async (): Promise<void> => {
    if (disposed || !nodeDialog || nodeDialog.testing || !client?.testAcpNode) return;
    const security = classifyEndpointSecurity(nodeDialog.endpoint);
    if (!security.ok) {
      nodeDialog.error = security.message;
      nodeDialog.testResult = null;
      markNodeDialogDirty();
      render();
      return;
    }
    if (security.requiresInsecureConfirm && !nodeDialog.allowInsecurePublicHttp) {
      nodeDialog.error = '公网明文 HTTP 地址存在泄露风险，请先勾选风险确认后再测试。';
      nodeDialog.testResult = null;
      markNodeDialogDirty();
      render();
      return;
    }
    if (nodeDialog.mode === 'add' && !nodeDialog.secret.trim()) {
      nodeDialog.error = '请先填写访问密钥后再测试连接。';
      nodeDialog.testResult = null;
      markNodeDialogDirty();
      render();
      return;
    }
    nodeDialog.testing = true;
    nodeDialog.error = '';
    nodeDialog.testResult = null;
    markNodeDialogDirty();
    render();
    try {
      const payload: AcpNodeTestPayload = {
        endpoint: security.normalizedUrl,
        ...(nodeDialog.mode === 'edit' && nodeDialog.nodeId ? { id: nodeDialog.nodeId } : {}),
        ...(nodeDialog.secret.trim() ? { secret: nodeDialog.secret.trim() } : {}),
        ...(customCertificate && nodeDialog.tlsCaPath.trim() ? { tlsCaPath: nodeDialog.tlsCaPath.trim() } : {}),
        ...(nodeDialog.tlsCaPem.trim() ? { tlsCaPem: nodeDialog.tlsCaPem.trim() } : {}),
        ...(nodeDialog.allowInsecurePublicHttp ? { allowInsecurePublicHttp: true } : {}),
      };
      const res = await client.testAcpNode(payload);
      if (disposed || !nodeDialog) return;
      nodeDialog.testResult = res;
    } catch {
      if (!disposed && nodeDialog) {
        nodeDialog.testResult = {
          ok: false,
          reachable: false,
          errorCode: 'REMOTE_NODE_UNREACHABLE',
          error: '测试连接失败。',
        };
      }
    } finally {
      if (nodeDialog) {
        nodeDialog.testing = false;
        markNodeDialogDirty();
      }
      if (!disposed && opened) render();
    }
  };

  const saveNodeDialog = async (activateAfter = false): Promise<void> => {
    if (disposed || !nodeDialog || nodeDialog.saving) return;
    const name = nodeDialog.name.trim();
    if (!name || name.length > 48) {
      nodeDialog.error = '节点名称需为 1~48 个字符。';
      markNodeDialogDirty();
      render();
      return;
    }
    const security = classifyEndpointSecurity(nodeDialog.endpoint);
    if (!security.ok) {
      nodeDialog.error = security.message;
      markNodeDialogDirty();
      render();
      return;
    }
    if (security.requiresInsecureConfirm && !nodeDialog.allowInsecurePublicHttp) {
      nodeDialog.error = '请先勾选「' + CONSOLE_NODES_PUBLIC_HTTP_CONFIRM_TEXT + '」后再保存。';
      markNodeDialogDirty();
      render();
      return;
    }
    const secret = nodeDialog.secret.trim();
    if (nodeDialog.mode === 'add' && !secret) {
      nodeDialog.error = '新增远端节点必须填写访问密钥。';
      markNodeDialogDirty();
      render();
      return;
    }
    const savedMode = nodeDialog.mode;
    const editedId = savedMode === 'edit' ? nodeDialog.nodeId : null;
    if (savedMode === 'edit' && !editedId) return;
    const prevNodeIds = new Set(remoteNodes.map((item) => item.id));
    nodeDialog.saving = true;
    nodeDialog.error = '';
    markNodeDialogDirty();
    render();
    try {
      const trimmedCaPem = nodeDialog.tlsCaPem.trim();
      // ST 保持两步启用，单步模式由注入的客户端完成启用。
      const payload: AcpNodeMutatePayload = {
        ...(savedMode === 'edit' || nodeSaveMode === 'save-and-activate' ? { activate: activateAfter } : {}),
        name,
        ...(nodeDialog.note.trim() || savedMode === 'edit' ? { note: nodeDialog.note.trim() } : {}),
        endpoint: security.normalizedUrl,
        ...(secret ? { secret } : {}),
        ...(!customCertificate ? {} : nodeDialog.tlsCaPath.trim()
          ? { tlsCaPath: nodeDialog.tlsCaPath.trim() }
          : savedMode === 'edit'
            ? { tlsCaPath: '' }
            : {}),
        ...(trimmedCaPem
          ? { tlsCaPem: trimmedCaPem }
          : savedMode === 'edit' && nodeDialog.tlsCaPemTouched
            ? { tlsCaPem: null }
            : {}),
        allowInsecurePublicHttp: security.requiresInsecureConfirm
          ? nodeDialog.allowInsecurePublicHttp
          : false,
      };
      const res =
        savedMode === 'edit' && editedId
          ? await client?.updateAcpNode?.(editedId, payload)
          : await client?.addAcpNode?.(payload);
      if (disposed) return;
      if (!res || !res.ok) {
        if (nodeDialog) {
          nodeDialog.saving = false;
          nodeDialog.error = res?.error || '保存远端节点失败。';
          markNodeDialogDirty();
        }
        render();
        return;
      }
      applyNodesState(res);
      if (editedId) {
        notices.delete(editedId);
        nodeTestResults.delete(editedId);
        versions.delete(editedId);
      }

      // 仅在明确要求启用且适配器未完成启用时，再调用激活接口。
      if (activateAfter) {
        const returnedId = typeof res.node?.id === 'string' ? res.node.id.trim() : '';
        const activated = nodeSaveMode === 'save-and-activate' && res.activated === true;
        const savedNodeId = editedId || (nodeSaveMode === 'save-and-activate' && res.savedNodeId?.trim()) || returnedId || (
          remoteNodes.find((item) => !prevNodeIds.has(item.id)) ??
          remoteNodes.find(
            (item) => item.endpoint === security.normalizedUrl && item.name === name,
          ) ??
          remoteNodes[remoteNodes.length - 1]
        )?.id || '';
        // 先关闭对话框，避免第二步失败时用户误点再次保存造成重复创建节点。
        clearNodeExportPairingArm();
        nodeDialog = null;
        if (!activated && (!savedNodeId || !client?.activateAcpNode)) {
          nodesNotice = { tone: 'error', text: CONSOLE_NODES_SAVED_ACTIVATE_FAILED_TEXT };
          toast(CONSOLE_NODES_SAVED_ACTIVATE_FAILED_TEXT);
          render();
          return;
        }
        try {
          const actRes: AcpNodeActivateResponse = activated
            ? { ok: true, activeNodeId: editedId || res.savedNodeId || res.activeNodeId || savedNodeId,
                activeNodeName: res.node?.name || name, activeNodeType: 'remote' }
            : await client!.activateAcpNode!(savedNodeId);
          if (disposed) return;
          if (actRes.busy || actRes.errorCode === 'REMOTE_NODE_SWITCH_BUSY') {
            nodesNotice = { tone: 'error', text: CONSOLE_NODES_SAVED_ACTIVATE_BUSY_TEXT };
            toast(CONSOLE_NODES_SAVED_ACTIVATE_BUSY_TEXT);
            render();
            return;
          }
          if (!actRes.ok) {
            const failMsg = actRes.error
              ? '节点已保存，但未能立即启用：' + actRes.error
              : CONSOLE_NODES_SAVED_ACTIVATE_FAILED_TEXT;
            nodesNotice = { tone: 'error', text: failMsg };
            toast(failMsg);
            render();
            return;
          }
          resetNodeLogin();
          const previous = usageIdentity();
          activeNodeId = actRes.activeNodeId || savedNodeId;
          syncNodeContext(previous);
          activeNodeName = actRes.activeNodeName || res.node?.name || name;
          activeNodeType = actRes.activeNodeType === 'remote' ? 'remote' : 'local';
          activeNodeAvailable = true;
          noAvailableNodes = false;
          quota = null;
          const okMsg = (editedId ? '已保存并启用远端节点 ' : '已添加并启用远端节点 ') + activeNodeName + '。';
          nodesNotice = { tone: 'ok', text: okMsg };
          toast(okMsg);
          try {
            void options.onNodeActivated?.(activeNodeId);
          } catch {
            // 回调异常不影响启用成功态。
          }
          void loadAuthStatus();
          render();
          return;
        } catch {
          if (!disposed) {
            nodesNotice = { tone: 'error', text: CONSOLE_NODES_SAVED_ACTIVATE_FAILED_TEXT };
            toast(CONSOLE_NODES_SAVED_ACTIVATE_FAILED_TEXT);
            render();
          }
          return;
        }
      }

      clearNodeExportPairingArm();
      nodeDialog = null;
      nodesNotice = {
        tone: 'ok',
        text: savedMode === 'edit' ? '已更新远端节点配置。' : '已添加远端节点。',
      };
      render();
    } catch {
      if (!disposed && nodeDialog) {
        nodeDialog.saving = false;
        nodeDialog.error = '保存远端节点失败，请稍后重试。';
        markNodeDialogDirty();
        render();
      }
    }
  };

  const renderNodeDialogCard = (
    dialog: NonNullable<typeof nodeDialog>,
  ): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-console-prompt-dialog agy-console-node-dialog');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.dataset.agyNodeDialog = dialog.mode;

    card.append(
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-title',
        dialog.mode === 'edit' ? '编辑远端节点' : '添加远端节点',
      ),
    );

    const endpointRaw = dialog.endpoint.trim();
    const endpointCheck = endpointRaw ? classifyEndpointSecurity(endpointRaw) : null;

    // 0. 粘贴一键配对串
    const pairingBox = createNode(doc, 'div', 'agy-console-node-pairing-box');
    const pairingHead = createNode(doc, 'div', 'agy-console-node-pairing-head');
    const pairingTitleLabel = createNode(
      doc,
      'label',
      'agy-console-prompt-dialog-text',
      '粘贴一键配对串',
    );
    pairingTitleLabel.htmlFor = 'agy-console-node-pairing-input';
    pairingHead.append(pairingTitleLabel);
    if (pairingExport && dialog.mode === 'edit' && dialog.nodeId) {
      const currentNow = now();
      const exportArmed = !dialog.exportingPairing && nodeExportPairingArmedUntil > currentNow;
      const exportRemainSec = exportArmed
        ? Math.max(1, Math.ceil((nodeExportPairingArmedUntil - currentNow) / 1000))
        : 0;
      const exportBtnText = dialog.exportingPairing
        ? CONSOLE_NODES_EXPORT_PAIRING_BUSY_TEXT
        : exportArmed
          ? CONSOLE_NODES_EXPORT_PAIRING_ARMED_TEXT + '(' + String(exportRemainSec) + 's)'
          : CONSOLE_NODES_EXPORT_PAIRING_TEXT;
      const exportBtn = createButton(
        doc,
        'agy-console-btn agy-console-node-pairing-export-btn' + (exportArmed ? ' is-armed' : ''),
        exportBtnText,
      );
      exportBtn.dataset.agyAction = 'node-dialog-export-pairing';
      exportBtn.dataset.armed = exportArmed ? 'true' : 'false';
      exportBtn.disabled = dialog.exportingPairing || dialog.saving;
      exportBtn.addEventListener('click', () => {
        void handleExportNodePairing();
      });
      nodeExportPairingButton = exportBtn;
      pairingHead.append(exportBtn);
    }
    const pairingInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input');
    pairingInput.id = 'agy-console-node-pairing-input';
    pairingInput.type = 'text';
    pairingInput.placeholder = '粘贴节点一键配对串（agy-node://v1/...），自动填充配置并测试连接';
    pairingInput.value = dialog.pairingUri;
    pairingInput.autocomplete = 'off';
    pairingInput.spellcheck = false;
    pairingInput.dataset.agyNodeField = 'pairingUri';

    const pairingErrEl = createNode(
      doc,
      'div',
      'agy-console-node-pairing-error',
      dialog.pairingError,
    );
    pairingErrEl.dataset.agyNodePairingError = 'true';
    pairingErrEl.hidden = !dialog.pairingError;

    const caBadgeRow = createNode(doc, 'div', 'agy-console-node-ca-badge');
    caBadgeRow.dataset.agyNodeCaBadge = 'true';
    caBadgeRow.hidden = !dialog.tlsCaPem.trim();
    const caBadgeText = createNode(doc, 'span', undefined, options.showCaPemWebViewHint
      ? '配对串含 CA 证书，TT WebView 需由系统信任该证书。' : '已包含节点内置 HTTPS 证书');
    const caClearBtn = createButton(
      doc,
      'agy-console-node-ca-clear-btn',
      '清除内置证书',
    );
    caClearBtn.dataset.agyAction = 'clear-node-ca-pem';
    caClearBtn.addEventListener('click', () => {
      if (!nodeDialog) return;
      nodeDialog.tlsCaPem = '';
      nodeDialog.tlsCaPemTouched = true;
      caBadgeRow.hidden = true;
    });
    caBadgeRow.append(caBadgeText, caClearBtn);

    let lastAppliedPairing = '';
    const applyPairingUri = (rawValue: string): void => {
      if (!nodeDialog) return;
      nodeDialog.pairingUri = rawValue;
      const trimmed = rawValue.trim();
      if (!trimmed) {
        lastAppliedPairing = '';
        nodeDialog.pairingError = '';
        pairingErrEl.textContent = '';
        pairingErrEl.hidden = true;
        return;
      }
      if (trimmed === lastAppliedPairing) return;
      const decoded = decodeRemoteNodePairingUri(trimmed);
      if (!decoded.ok) {
        lastAppliedPairing = '';
        nodeDialog.pairingError = PAIRING_ERROR_SAFE_HINT;
        pairingErrEl.textContent = PAIRING_ERROR_SAFE_HINT;
        pairingErrEl.hidden = false;
        return;
      }
      lastAppliedPairing = trimmed;
      nodeDialog.name = decoded.payload.name || nodeDialog.name;
      nodeDialog.endpoint = decoded.payload.endpoint;
      nodeDialog.secret = decoded.payload.secret;
      nodeDialog.tlsCaPem = decoded.payload.caPem ?? '';
      nodeDialog.tlsCaPemTouched = true;
      nodeDialog.pairingError = '';
      nodeDialog.error = '';
      pairingErrEl.textContent = '';
      pairingErrEl.hidden = true;
      caBadgeRow.hidden = !nodeDialog.tlsCaPem.trim();
      nameInput.value = nodeDialog.name;
      epInput.value = nodeDialog.endpoint;
      secretInput.value = nodeDialog.secret;
      void testNodeDialogDraft();
    };

    pairingInput.addEventListener('input', () => {
      applyPairingUri(pairingInput.value);
    });
    pairingBox.append(pairingHead, pairingInput, pairingErrEl, caBadgeRow);
    if (dialog.exportPairingNotice) {
      const exportNoticeEl = createNode(
        doc,
        'div',
        'agy-console-node-pairing-export-notice ' +
          (dialog.exportPairingNotice.tone === 'ok' ? 'is-ok' : 'is-error'),
        dialog.exportPairingNotice.text,
      );
      exportNoticeEl.dataset.agyNodePairingExportNotice = 'true';
      exportNoticeEl.setAttribute('aria-live', 'polite');
      pairingBox.append(exportNoticeEl);
    }
    if (dialog.mode === 'edit' && dialog.exportedPairingFallbackUri) {
      const fallbackRow = createNode(doc, 'div', 'agy-console-node-pairing-export-fallback');
      const fallbackInput = createNode(
        doc,
        'input',
        'agy-console-prompt-dialog-input agy-console-node-pairing-export-input',
      );
      fallbackInput.type = 'text';
      fallbackInput.readOnly = true;
      fallbackInput.setAttribute('readonly', 'true');
      fallbackInput.autocomplete = 'off';
      fallbackInput.spellcheck = false;
      fallbackInput.value = dialog.exportedPairingFallbackUri;
      fallbackInput.dataset.agyNodeExportedPairing = 'true';
      fallbackInput.addEventListener('focus', () => {
        try {
          fallbackInput.select?.();
        } catch {
          // 忽略测试桩缺少 select
        }
      });
      const hideBtn = createButton(
        doc,
        'agy-console-btn agy-console-node-pairing-hide-btn',
        CONSOLE_NODES_EXPORT_PAIRING_HIDE_TEXT,
      );
      hideBtn.dataset.agyAction = 'node-dialog-hide-exported-pairing';
      hideBtn.addEventListener('click', () => {
        if (!nodeDialog) return;
        nodeDialog.exportedPairingFallbackUri = '';
        nodeDialog.exportPairingNotice = null;
        markNodeDialogDirty();
        render();
      });
      fallbackRow.append(fallbackInput, hideBtn);
      pairingBox.append(fallbackRow);
      try {
        fallbackInput.select?.();
      } catch {
        // 忽略测试桩缺少 select
      }
    }
    card.append(pairingBox);

    // 1. 节点名称
    const nameLabel = createNode(doc, 'label', 'agy-console-node-field');
    nameLabel.append(createNode(doc, 'span', 'agy-console-prompt-dialog-text', '节点名称（1~48 字符）'));
    const nameInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input');
    nameInput.type = 'text';
    nameInput.maxLength = 48;
    nameInput.placeholder = '例如：VPS-东京';
    nameInput.value = dialog.name;
    nameInput.dataset.agyNodeField = 'name';
    nameInput.addEventListener('input', () => {
      if (!nodeDialog) return;
      nodeDialog.name = nameInput.value;
      if (nodeDialog.error) {
        nodeDialog.error = '';
      }
    });
    nameLabel.append(nameInput);
    card.append(nameLabel);

    card.append(createNodeNoteField(doc, dialog));

    // 2. 节点地址
    const epLabel = createNode(doc, 'label', 'agy-console-node-field');
    epLabel.append(createNode(doc, 'span', 'agy-console-prompt-dialog-text', '节点地址（Endpoint）'));
    const epInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input');
    epInput.type = 'text';
    epInput.placeholder = 'https://node.example.com 或 http://100.x.y.z:18767';
    epInput.value = dialog.endpoint;
    epInput.dataset.agyNodeField = 'endpoint';
    epInput.addEventListener('input', () => {
      if (!nodeDialog) return;
      const prevPublic =
        nodeDialog.endpoint.trim().length > 0 &&
        (() => {
          const r = classifyEndpointSecurity(nodeDialog.endpoint);
          return r.ok && r.requiresInsecureConfirm;
        })();
      nodeDialog.endpoint = epInput.value;
      const nextCheck = nodeDialog.endpoint.trim()
        ? classifyEndpointSecurity(nodeDialog.endpoint)
        : null;
      const nextPublic = Boolean(nextCheck && nextCheck.ok && nextCheck.requiresInsecureConfirm);
      if (!nextPublic) {
        nodeDialog.allowInsecurePublicHttp = false;
      }
      if (prevPublic !== nextPublic || (nextCheck && !nextCheck.ok)) {
        markNodeDialogDirty();
        render();
      }
    });
    epLabel.append(epInput);
    card.append(epLabel);

    // 实时地址安全校验提示（公网明文 HTTP 高危警告 / SSRF 或格式错误）
    if (endpointCheck && !endpointCheck.ok) {
      const epErr = createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-error',
        endpointCheck.message,
      );
      epErr.dataset.agyEndpointError = endpointCheck.code;
      card.append(epErr);
    } else if (endpointCheck && endpointCheck.ok && endpointCheck.requiresInsecureConfirm) {
      const warnBox = createNode(doc, 'div', 'agy-console-node-public-http-warn');
      warnBox.dataset.agyPublicHttpWarning = 'true';
      warnBox.append(
        createNode(
          doc,
          'p',
          'agy-console-node-public-http-text',
          '高风险提示：当前地址为公网明文 HTTP，访问密钥与对话数据将以明文传输。建议改用 HTTPS、Tailscale / WireGuard 私网或 SSH 隧道。',
        ),
      );
      const checkLabel = createNode(doc, 'label', 'agy-console-node-public-http-check');
      const checkInput = createNode(doc, 'input');
      checkInput.type = 'checkbox';
      checkInput.checked = dialog.allowInsecurePublicHttp;
      checkInput.dataset.agyNodeField = 'allowInsecurePublicHttp';
      checkInput.addEventListener('change', () => {
        if (!nodeDialog) return;
        nodeDialog.allowInsecurePublicHttp = Boolean(checkInput.checked);
        markNodeDialogDirty();
        render();
      });
      checkLabel.append(
        checkInput,
        createNode(doc, 'span', undefined, CONSOLE_NODES_PUBLIC_HTTP_CONFIRM_TEXT),
      );
      warnBox.append(checkLabel);
      card.append(warnBox);
    }

    // 3. 访问密钥（严格 type="password"，绝不回显明文）
    const secretLabel = createNode(doc, 'label', 'agy-console-node-field');
    secretLabel.append(
      createNode(
        doc,
        'span',
        'agy-console-prompt-dialog-text',
        dialog.mode === 'edit' ? '访问密钥（留空则保持原密钥不变）' : '访问密钥（nodeSecret）',
      ),
    );
    const secretInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input');
    secretInput.type = 'password';
    secretInput.placeholder =
      dialog.mode === 'edit' ? '留空则保持原密钥不变' : '粘贴远端生成的 64 位访问密钥';
    secretInput.value = dialog.secret;
    secretInput.dataset.agyNodeField = 'secret';
    secretInput.addEventListener('input', () => {
      if (!nodeDialog) return;
      nodeDialog.secret = secretInput.value;
    });
    secretLabel.append(secretInput);
    card.append(secretLabel);

    // 4. 自定义 CA 证书路径（可选）
    if (customCertificate) {
      const caLabel = createNode(doc, 'label', 'agy-console-node-field');
      caLabel.append(
        createNode(doc, 'span', 'agy-console-prompt-dialog-text', '自定义 CA 证书路径（可选）'),
      );
      const caInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input');
      caInput.type = 'text';
      caInput.placeholder = '留空使用系统信任根证书，例如 /path/to/ca.pem';
      caInput.value = dialog.tlsCaPath;
      caInput.dataset.agyNodeField = 'tlsCaPath';
      caInput.addEventListener('input', () => {
        if (!nodeDialog) return;
        nodeDialog.tlsCaPath = caInput.value;
      });
      caLabel.append(caInput);
      card.append(caLabel);
    }

    // 测试连接结果回显
    if (dialog.testResult) {
      const testBox = createNode(
        doc,
        'div',
        'agy-console-node-dialog-test ' +
          (dialog.testResult.ok && dialog.testResult.reachable ? 'is-ok' : 'is-error'),
        formatNodeTestStatusText(dialog.testResult),
      );
      testBox.dataset.agyNodeTestResult =
        dialog.testResult.ok && dialog.testResult.reachable ? 'ok' : 'error';
      card.append(testBox);
    }

    // 表单校验 / 保存错误
    if (dialog.error) {
      const errNode = createNode(doc, 'div', 'agy-console-prompt-dialog-error', dialog.error);
      errNode.dataset.agyNodeDialogError = 'true';
      card.append(errNode);
    }

    const actions = createNode(doc, 'div', 'agy-console-prompt-dialog-actions');
    const testBtn = createButton(
      doc,
      'agy-console-btn agy-console-node-dialog-test-btn',
      dialog.testing ? '测试中…' : '测试连接',
    );
    testBtn.dataset.agyAction = 'node-dialog-test';
    testBtn.disabled = dialog.testing || dialog.saving;
    testBtn.addEventListener('click', () => {
      void testNodeDialogDraft();
    });

    const cancelBtn = createButton(doc, 'agy-console-btn', '取消');
    cancelBtn.dataset.agyAction = 'node-dialog-cancel';
    cancelBtn.disabled = dialog.saving;
    cancelBtn.addEventListener('click', () => {
      clearNodeExportPairingArm();
      nodeDialog = null;
      render();
    });

    const saveBlockedBySecurity =
      Boolean(endpointCheck && !endpointCheck.ok) ||
      Boolean(
        endpointCheck &&
          endpointCheck.ok &&
          endpointCheck.requiresInsecureConfirm &&
          !dialog.allowInsecurePublicHttp,
      );
    const highlightActivate =
      dialog.mode === 'add' && (noAvailableNodes || !activeNodeAvailable || !activeNodeId);
    const saveBtn = createButton(
      doc,
      'agy-console-btn' + (highlightActivate ? '' : ' is-primary'),
      dialog.saving
        ? '保存中…'
        : dialog.mode === 'add'
          ? CONSOLE_NODES_SAVE_ONLY_TEXT
          : '保存',
    );
    saveBtn.dataset.agyAction = 'node-dialog-save';
    saveBtn.disabled = dialog.saving || dialog.testing || saveBlockedBySecurity;
    saveBtn.addEventListener('click', () => {
      void saveNodeDialog(false);
    });

    if (dialog.mode === 'add' || (nodeSaveMode === 'save-and-activate' && dialog.nodeId !== activeNodeId)) {
      const saveActivateBtn = createButton(
        doc,
        'agy-console-btn' + (highlightActivate ? ' is-primary' : ''),
        dialog.saving ? '保存中…' : CONSOLE_NODES_SAVE_AND_ACTIVATE_TEXT,
      );
      saveActivateBtn.dataset.agyAction = 'node-dialog-save-activate';
      saveActivateBtn.disabled = dialog.saving || dialog.testing || saveBlockedBySecurity;
      saveActivateBtn.addEventListener('click', () => {
        void saveNodeDialog(true);
      });
      if (dialog.mode === 'add' && nodeSaveMode === 'save-and-activate') actions.append(testBtn, cancelBtn, saveActivateBtn);
      else actions.append(testBtn, cancelBtn, saveBtn, saveActivateBtn);
    } else {
      actions.append(testBtn, cancelBtn, saveBtn);
    }
    card.append(actions);
    return card;
  };

  type VersionInfo = Partial<
    RemoteNodeUpdateCheckResponse & SystemUpdateStatusResponse & { dockerRemoteOnly?: boolean }
  >;
  type UpdateAction = 'status' | 'check' | 'update' | 'upgrade' | 'restart' | 'node-restart';
  const versions = new Map<string, VersionInfo>();
  const pending = new Map<string, UpdateAction>();
  const notices = new Map<string, { text: string; error: boolean; command?: string }>();
  let localRestartEpoch = 0;
  let onLocalReconnect: (() => void) | undefined;
  const cancelRecovery = new Map<string, () => void>();
  let statusLoaded = false;
  let updateEpoch = 0;
  const isLocalRemoteOnly = (): boolean =>
    dockerRemoteOnly || versions.get(LOCAL_NODE_ID)?.dockerRemoteOnly === true;
  const knownIds = () => [...localIds, ...remoteNodes.map(n => n.id)];
  const outdated = (id: string) => {
    const info = versions.get(id);
    return info?.agyOutdated === true || info?.agyCliUpdateRequired === true;
  };
  const hasAnyOutdatedAgy = () => knownIds().some(outdated) || outdated(activeNodeId);
  const redrawUpdates = () => {
    if (opened && !disposed && activeTab === 'control') render();
  };
  const applyAgyFlags = (patch: ConsoleModalStatePatch) => {
    const active = patch.activeNodeId ?? activeNodeId;
    // 服务端快照里的版本探测来自本机，强制升级错误则归属当时的活跃节点。
    const measured = patch.pluginCommit !== undefined ? LOCAL_NODE_ID : active;
    const wasActiveOutdated = outdated(active);
    const wasMeasuredOutdated = outdated(measured);
    if (active && typeof patch.agyCliUpdateRequired === 'boolean') {
      versions.set(active, { ...versions.get(active), agyCliUpdateRequired: patch.agyCliUpdateRequired });
    }
    const info = { ...versions.get(measured) };
    if (typeof patch.agyOutdated === 'boolean') info.agyOutdated = patch.agyOutdated;
    if (patch.agyVersion) info.agyVersion = patch.agyVersion;
    if (patch.pluginVersion) info.currentVersion = patch.pluginVersion;
    if (patch.pluginCommit) info.currentCommit = patch.pluginCommit;
    if (patch.installedVersion !== undefined) info.installedVersion = patch.installedVersion;
    if (patch.installedCommit !== undefined) info.installedCommit = patch.installedCommit;
    if (typeof patch.restartRequired === 'boolean') info.restartRequired = patch.restartRequired;
    if (patch.updateMode) {
      info.updateMode = patch.updateMode;
      if (!patch.updateMode.endsWith('readonly')) info.manualCommand = undefined;
    }
    if (patch.minRecommendedAgyVersion !== undefined) info.minRecommendedAgyVersion = patch.minRecommendedAgyVersion;
    const changed = (Object.keys(info) as (keyof VersionInfo)[]).some(key => info[key] !== versions.get(measured)?.[key]);
    if (measured && changed) versions.set(measured, info);
    return changed || outdated(active) !== wasActiveOutdated || outdated(measured) !== wasMeasuredOutdated;
  };
  applyAgyFlags(options);
  const unsubscribeVersion = client?.onAgyVersionChange?.(patch => {
    if (patch && applyAgyFlags(patch)) redrawUpdates();
  });

  const publicHttp = (id: string) => {
    const endpoint = remoteNodes.find(n => n.id === id)?.endpoint;
    if (!endpoint) return false;
    const security = classifyEndpointSecurity(endpoint);
    return security.ok && security.category === 'public_http';
  };
  const readOnly = (id: string) => {
    const mode = versions.get(id)?.updateMode;
    return mode === 'readonly' || mode === 'docker-readonly';
  };
  const environment = (id: string) => {
    const info = versions.get(id);
    if (publicHttp(id)) return '公网明文 HTTP';
    if (info?.updateMode === 'release-bundle') return '发布包';
    if (info?.updateMode === 'docker-hot') return 'NAS Docker 热更';
    if (info?.updateMode === 'docker-readonly') {
      return id === LOCAL_NODE_ID && isLocalRemoteOnly() ? 'Docker · 宿主机更新' : 'Docker 旧底座';
    }
    if (info?.updateMode === 'readonly') return '只读目录';
    if (info?.platform === 'win32') return 'Windows 裸机';
    if (info?.platform === 'linux') return 'Linux systemd';
    if (info?.platform === 'darwin') return 'macOS 裸机';
    return info?.updateMode === 'git' ? 'Git' : '环境待检查';
  };

  // 每个目标独立等待重启。即使探测请求没有返回，截止计时器也会结束等待。
  const waitForRestart = (
    id: string,
    target: {
      newCommit?: string;
      newVersion?: string;
      previousBootId?: string;
      manualRestart?: boolean;
    },
  ) =>
    new Promise<{ ok: boolean; health?: AcpNodeTestResponse }>(resolve => {
      let finished = false;
      let retry: ReturnType<typeof setTimeout>;
      const finish = (ok: boolean, health?: AcpNodeTestResponse) => {
        if (finished) return;
        finished = true;
        clearTimeout(retry);
        clearTimeout(deadline);
        cancelRecovery.delete(id);
        resolve({ ok, ...(health ? { health } : {}) });
      };
      const deadline = setTimeout(() => finish(false), 45_000);
      cancelRecovery.set(id, () => finish(false));
      const probe = async () => {
        try {
          const health = id === LOCAL_NODE_ID
            ? await client?.fetchHealthInfo?.()
            : await client?.testAcpNode?.(id);
          if (finished) return;
          if (health?.ok && (!('reachable' in health) || health.reachable)) {
            if (target.manualRestart) {
              const currentBootId = 'bootId' in health ? health.bootId : undefined;
              const ready = target.previousBootId && currentBootId
                ? currentBootId !== target.previousBootId
                : true;
              if (ready) return finish(true, 'reachable' in health ? health : { ...health, reachable: true });
            } else {
              const version = health.pluginVersion || ('nodeVersion' in health ? health.nodeVersion : undefined);
              const matches = target.newCommit
                ? health.commit && (health.commit.startsWith(target.newCommit) || target.newCommit.startsWith(health.commit))
                : version && version === target.newVersion;
              if (matches) return finish(true, 'reachable' in health ? health : undefined);
            }
          }
        } catch {
          // 重启期间暂时无法连接。
        }
        if (!finished) retry = setTimeout(probe, 1500);
      };
      retry = setTimeout(probe, 1500);
    });

  const runUpdateAction = async (id: string, action: Exclude<UpdateAction, 'restart'>) => {
    if (!opened || disposed || pending.has(id)) return;
    const local = id === LOCAL_NODE_ID;
    if (local && !localNode) return;
    const currentInfo = versions.get(id);
    if (action === 'update' && (readOnly(id) || (local && !currentInfo?.updateMode) || currentInfo?.restartRequired === true)) return;
    if (publicHttp(id)) return;
    if (action === 'node-restart' && local && (!canRestartService || restarting)) return;
    const epoch = updateEpoch;
    const manualLocal = local && action === 'node-restart';
    const restartEpoch = manualLocal ? ++localRestartEpoch : localRestartEpoch;
    const current = () => epoch === updateEpoch && opened && !disposed &&
      (!manualLocal || restartEpoch === localRestartEpoch);
    pending.set(id, action);
    notices.delete(id);
    if (action !== 'status') {
      clearUpgradeArm();
      clearNodeRestartArm();
      redrawUpdates();
    }
    try {
      if (action === 'status' || action === 'check') {
        const response = action === 'status' ? await client?.getSystemUpdateStatus?.()
          : local ? await client?.checkSystemUpdate?.() : await client?.checkRemoteNodeUpdate?.(id);
        if (!current() || !response) return;
        if (!response.ok) throw response;
        const nextInfo: VersionInfo = {
          ...versions.get(id),
          ...response,
          manualCommand: response.manualCommand,
          installedVersion: response.installedVersion,
          installedCommit: response.installedCommit,
          restartRequired: response.restartRequired === true,
        };
        if (!nextInfo.updateMode?.endsWith('readonly')) {
          nextInfo.manualCommand = undefined;
        }
        versions.set(id, nextInfo);
        if ('dockerRemoteOnly' in response && typeof response.dockerRemoteOnly === 'boolean') {
          dockerRemoteOnly = response.dockerRemoteOnly;
        }
        if (action === 'status') {
          statusLoaded = true;
          if ('canRestartService' in response && typeof response.canRestartService === 'boolean') {
            canRestartService = response.canRestartService;
          }
        }
        return;
      }
      if (action === 'upgrade') {
        const result = local ? await client?.upgradeSystemAgy?.() : await client?.upgradeRemoteNodeAgy?.(id);
        if (!current()) return;
        if (!result?.ok || result.rolledBack) throw result;
        versions.set(id, { ...versions.get(id), agyVersion: result.newVersion,
          agyOutdated: false, agyCliUpdateRequired: false });
        notices.set(id, { text: result.message || 'agy 已升级至 ' + result.newVersion, error: false });
        return;
      }
      if (manualLocal) {
        let reconnected = false;
        onLocalReconnect = () => {
          reconnected = true;
          cancelRecovery.get(id)?.();
        };
        const result = options.onRestartService
          ? await options.onRestartService()
          : await client?.restartService();
        if (!current()) return;
        if (result?.ok === false || (!options.onRestartService && !result)) {
          throw new Error(result?.message || '重启服务失败，请稍后重试。');
        }
        const recovery = reconnected ? undefined : await waitForRestart(id, {
          manualRestart: true, previousBootId: result?.previousBootId,
        });
        if (!current()) return;
        if (!reconnected && !recovery?.ok) throw new Error('服务重连超时，请稍后手动刷新页面。');
        // HELLO 可先于探测到达。健康接口未提供 agy 版本时，只补读一次本机状态。
        const syncHealth = async () => {
          const health = recovery?.health ?? await client?.fetchHealthInfo?.();
          if (!current() || !health?.ok) return;
          syncNodeVersions(id, { ...health, reachable: true });
          redrawUpdates();
          if (health.agyVersion) return;
          const status = await client?.getSystemUpdateStatus?.();
          if (!current() || !status?.ok || pending.has(id)) return;
          versions.set(id, { ...versions.get(id), agyVersion: status.agyVersion,
            agyOutdated: status.agyOutdated, agyCliUpdateRequired: status.agyCliUpdateRequired });
          redrawUpdates();
        };
        void syncHealth().catch(() => {});
        notices.set(id, { text: CONSOLE_RESTART_READY_TEXT, error: false });
        toast(CONSOLE_RESTART_READY_TEXT);
        return;
      }
      if (action === 'node-restart') {
        const result = await client?.restartRemoteNode?.(id);
        if (!current()) return;
        if (!result?.ok) throw result;
        const recovery = await waitForRestart(id, {
          manualRestart: true,
          previousBootId: result.previousBootId,
        });
        if (!current()) return;
        if (!recovery.ok) throw new Error('等待远端节点重启超时，请检查节点状态后重试。');
        if (recovery.health) {
          nodeTestResults.set(id, recovery.health);
          syncNodeVersions(id, recovery.health);
        }
        notices.set(id, { text: '节点已重启，服务已恢复。', error: false });
        return;
      }
      const result = local ? await client?.triggerSystemUpdate?.() : await client?.triggerRemoteNodeUpdate?.(id);
      if (!current()) return;
      if (!result?.ok) throw result;
      if (result.restarting) {
        pending.set(id, 'restart');
        redrawUpdates();
        const recovery = await waitForRestart(id, result);
        if (!current()) return;
        if (!recovery.ok) throw new Error('等待服务重启超时，请检查服务状态后重试。');
        if (recovery.health) {
          nodeTestResults.set(id, recovery.health);
          syncNodeVersions(id, recovery.health);
        }
      }
      const prevInfo = versions.get(id);
      const pendingRestart = result.restartRequired === true;
      const keepRunningVersion = pendingRestart || result.updateMode === 'release-bundle';
      versions.set(id, {
        ...prevInfo,
        currentVersion: keepRunningVersion ? (prevInfo?.currentVersion ?? result.previousVersion) : result.newVersion,
        currentCommit: keepRunningVersion ? (prevInfo?.currentCommit ?? result.previousCommit) : result.newCommit,
        ...(pendingRestart
          ? {
              installedVersion: result.installedVersion || result.newVersion,
              installedCommit: result.installedCommit || result.newCommit,
              restartRequired: true,
            }
          : {
              installedVersion: undefined,
              installedCommit: undefined,
              restartRequired: false,
            }),
        updateMode: result.updateMode ?? prevInfo?.updateMode,
        manualCommand: undefined,
        updateAvailable: false,
      });
      const message = result.message || (!result.updated ? '已是最新' : result.restarting
        ? '更新完成，服务已恢复。' : '更新完成，请重启服务。');
      const needsRefreshSuffix = local && result.updated && !message.includes('刷新');
      notices.set(id, { text: message + (needsRefreshSuffix ? '请刷新页面。' : ''), error: false });
    } catch (err) {
      if (!current()) return;
      const failure = err as { code?: string; message?: string; status?: number; rolledBack?: boolean;
        details?: { rolledBack?: boolean; manualCommand?: string } } | undefined;
      const rawMsg = typeof failure?.message === 'string' ? failure.message.trim() : '';
      const releaseErrorFallbacks: Record<string, string> = {
        RELEASE_NOT_AVAILABLE: '官方仓库暂无可用的正式 Release 版本。',
        RELEASE_ASSET_MISSING: '官方最新 Release 缺少插件包或校验文件，请稍后再试。',
        RELEASE_RATE_LIMITED: 'GitHub API 请求频率受限，请稍后再试。',
        RELEASE_DOWNLOAD_FAILED: '下载官方发布包失败，请检查网络连接或代理设置。',
        RELEASE_CHECKSUM_MISMATCH: '官方发布包 SHA-256 校验失败，已中止更新。',
        RELEASE_ARCHIVE_INVALID: '官方发布包格式或完整性校验失败，已中止更新。',
        RELEASE_DEPLOYMENT_INVALID: '当前安装目录不符合标准纯插件包结构或不可写，无法执行在线更新。',
        RELEASE_PUBLISH_FAILED: '写入更新文件失败，已回滚至原版本。',
        UPDATE_RESTORE_FAILED: '文件恢复不完整，已保留备份，请检查目录权限。',
      };
      let text = '';
      if (
        !local && (
          failure?.code === 'REMOTE_NODE_RESTART_UNSUPPORTED_LEGACY' ||
          (action === 'node-restart' && (failure?.status === 404 || /^not found$/i.test(rawMsg)))
        )
      ) {
        text = '该远端节点版本较旧，尚未支持网页远程重启，请先更新该节点。';
      } else if (
        !local && (
          failure?.status === 404 || failure?.code === 'REMOTE_NODE_UPDATE_UNSUPPORTED_LEGACY' || /^not found$/i.test(rawMsg)
        )
      ) {
        text = '该远端节点版本较旧，尚未支持网页在线更新，请先在节点机执行一次脚本更新。';
      } else if (
        !local && (
          failure?.code === 'REMOTE_NODE_UNREACHABLE' ||
          failure?.code === 'REMOTE_NODE_TIMEOUT' ||
          /Remote node is unreachable|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|Failed to communicate with remote node/i.test(rawMsg)
        )
      ) {
        text = '无法连接该远端节点，请检查节点是否已启动以及 IP/端口配置。';
      } else if (failure?.code && releaseErrorFallbacks[failure.code]) {
        text = rawMsg || releaseErrorFallbacks[failure.code]!;
      } else if (local && (failure?.status === 404 || /^not found$/i.test(rawMsg))) {
        text = '本机插件接口不可用或版本过旧，请重启酒馆或更新插件后重试。';
      } else {
        text = rawMsg || (failure?.status === 409 ? '当前服务忙碌，请稍后重试。' : '请求失败，请稍后重试。');
      }
      if ((failure?.details?.rolledBack || failure?.rolledBack) && !text.includes('已回滚')) {
        text += ' 已回滚至原版本。';
      }
      notices.set(id, { text, error: true, command: failure?.details?.manualCommand });
    } finally {
      if (current()) {
        if (manualLocal) onLocalReconnect = undefined;
        pending.delete(id);
        redrawUpdates();
      }
    }
  };

  const appendUpdateDot = (parent: HTMLElement, warn: boolean, available?: boolean) => {
    if (warn || available) parent.append(createNode(doc, 'span', 'agy-dot-notify' + (warn ? ' is-warn' : '')));
  };
  const tag = (text: string, tone = '') => createNode(doc, 'span', 'agy-update-tag ' + tone, text);
  const versionText = (version?: string, commit?: string) =>
    (version ? 'v' + version.replace(/^v/, '') : '待检查') + (commit ? ' (' + commit.slice(0, 7) + ')' : '');
  const agyTag = (id: string) =>
    id === LOCAL_NODE_ID && isLocalRemoteOnly()
      ? tag('仅远端模式')
      : tag('agy ' + (versions.get(id)?.agyVersion || '待检查') +
        (outdated(id) ? ' · 过旧' : ''), outdated(id) ? 'is-warn' : '');
  const statusTag = (id: string) => {
    const info = versions.get(id);
    if (info?.restartRequired) {
      return tag('已安装 ' + versionText(info.installedVersion || info.currentVersion) + '，等待重启酒馆', 'is-ok');
    }
    if (info?.updateAvailable) return tag('可更新 → ' + versionText(info.latestVersion), 'is-new');
    return info?.updateAvailable === false ? tag('已是最新', 'is-ok') : tag('尚未检查');
  };
  const copyCommand = (id: string, label: string, command?: string) => {
    const cmd = command || versions.get(id)?.manualCommand || (id === LOCAL_NODE_ID
      ? 'bash agy-bridge/docker-setup.sh update'
      : 'bash ~/.agy-tavern-node-docker/docker-setup.sh node-update');
    const button = createButton(doc, 'agy-console-btn is-warn-outline', label);
    button.title = cmd;
    button.dataset.agyAction = 'copy-update-command';
    button.addEventListener('click', async () => {
      button.textContent = await copyTextSafe(cmd) ? '已复制' : cmd;
    });
    return button;
  };
  const appendUpdateFeedback = (parent: HTMLElement, id: string) => {
    const action = pending.get(id);
    if (action === 'update' || action === 'restart' || action === 'upgrade' || action === 'node-restart') {
      const step = action === 'restart' ? '等待服务重启并验证版本…'
        : action === 'node-restart' ? (id === LOCAL_NODE_ID ? CONSOLE_RESTART_BUSY_TEXT : '正在重启远端节点并等待恢复…')
        : action === 'upgrade' ? '正在备份、升级并自检 agy…' : '正在检查版本并安装更新…';
      const track = createNode(doc, 'div', 'agy-update-progress-track');
      const fill = createNode(doc, 'div', 'agy-update-progress-fill');
      fill.style.width = action === 'restart' ? '85%' : action === 'node-restart' ? '75%' : '35%';
      track.append(fill);
      parent.append(createNode(doc, 'div', 'agy-console-muted', step), track);
    }
    const notice = notices.get(id);
    if (!notice) return;
    const banner = createNode(doc, 'div', 'agy-update-banner ' + (notice.error ? 'is-error' : 'is-ok'), notice.text);
    banner.setAttribute('role', 'status');
    if (notice.command) banner.append(copyCommand(id, '复制命令', notice.command));
    parent.append(banner);
  };

  const checkButton = () => {
    const ids = knownIds();
    const checking = ids.some(id => pending.get(id) === 'check');
    const button = createButton(doc, 'agy-console-btn', checking ? '检查中…' : '检查版本');
    button.dataset.agyAction = 'check-node-versions';
    button.disabled = ids.some(id => pending.has(id)) ||
      ((!localNode || !client?.checkSystemUpdate) && !(remoteNodes.length && client?.checkRemoteNodeUpdate));
    button.addEventListener('click', () => {
      for (const id of ids) void runUpdateAction(id, 'check');
    });
    return button;
  };
  const updateButton = (id: string) => {
    const local = id === LOCAL_NODE_ID;
    const info = versions.get(id);
    const available = info?.updateAvailable;
    const pendingRestart = info?.restartRequired === true;
    const localModeUnknown = local && !info?.updateMode;
    const label = local ? '更新插件' : '更新节点';
    const button = createButton(doc, 'agy-console-btn' + (available && !pendingRestart ? ' is-primary' : ''), label);
    button.dataset.agyAction = local ? 'update-plugin' : 'update-node';
    button.dataset.nodeId = id;
    button.disabled = pending.has(id) || readOnly(id) || localModeUnknown || pendingRestart || publicHttp(id) ||
      !(local ? client?.triggerSystemUpdate : client?.triggerRemoteNodeUpdate);
    button.addEventListener('click', () => void runUpdateAction(id, 'update'));
    return button;
  };

  let upgradeArm: {
    id: string;
    until: number;
    timer: ReturnType<typeof setTimeout>;
    paint: () => void;
  } | null = null;
  const clearUpgradeArm = () => {
    const previous = upgradeArm;
    upgradeArm = null;
    if (previous) {
      clearTimeout(previous.timer);
      previous.paint();
    }
  };
  const upgradeButton = (id: string, repair = false) => {
    const button = createButton(doc, 'agy-console-btn' + (outdated(id) ? ' is-warn-outline' : ''), '');
    button.dataset.agyAction = repair ? 'repair-agy' : 'upgrade-agy';
    button.dataset.nodeId = id;
    const localBlocked = id === LOCAL_NODE_ID && (isLocalRemoteOnly() || !localNodeAvailable);
    button.disabled = pending.has(id) || publicHttp(id) || localBlocked ||
      !(id === LOCAL_NODE_ID ? client?.upgradeSystemAgy : client?.upgradeRemoteNodeAgy);
    const paint = () => {
      const seconds = upgradeArm?.id === id ? Math.ceil((upgradeArm.until - now()) / 1000) : 0;
      button.dataset.armed = String(seconds > 0);
      button.textContent = pending.get(id) === 'upgrade' ? '升级中…' : seconds > 0
        ? '确认升级？(' + seconds + 's)' : repair ? '一键升级 agy' : '升级 agy';
    };
    if (upgradeArm?.id === id) upgradeArm.paint = paint;
    paint();
    button.addEventListener('click', () => {
      if (button.disabled) return;
      const confirmed = upgradeArm?.id === id && upgradeArm.until > now();
      clearUpgradeArm();
      if (confirmed) {
        void runUpdateAction(id, 'upgrade');
        return;
      }
      const tick = () => {
        if (!upgradeArm) return;
        if (upgradeArm.until <= now()) return clearUpgradeArm();
        upgradeArm.paint();
        upgradeArm.timer = setTimeout(tick, 1000);
      };
      upgradeArm = { id, until: now() + 5000, timer: setTimeout(tick, 1000), paint };
      paint();
    });
    return button;
  };

  let nodeRestartArm: {
    id: string;
    until: number;
    timer: ReturnType<typeof setTimeout>;
    paint: () => void;
  } | null = null;
  const clearNodeRestartArm = () => {
    const previous = nodeRestartArm;
    nodeRestartArm = null;
    if (previous) {
      clearTimeout(previous.timer);
      previous.paint();
    }
  };
  const leaveNodeView = () => {
    clearNodeRestartArm();
    localRestartEpoch++;
    onLocalReconnect = undefined;
    if (pending.get(LOCAL_NODE_ID) === 'node-restart') {
      cancelRecovery.get(LOCAL_NODE_ID)?.();
      pending.delete(LOCAL_NODE_ID);
    }
  };
  const restartNodeButton = (id: string) => {
    const button = createButton(doc, 'agy-console-btn', '');
    const local = id === LOCAL_NODE_ID;
    button.dataset.agyAction = local ? 'restart-service' : 'restart-node';
    if (local && !canRestartService) button.title = CONSOLE_RESTART_UNSUPPORTED_TEXT;
    button.dataset.nodeId = id;
    button.disabled = pending.has(id) || (local ? !canRestartService || restarting : publicHttp(id) || !client?.restartRemoteNode);
    const paint = () => {
      const seconds = nodeRestartArm?.id === id ? Math.ceil((nodeRestartArm.until - now()) / 1000) : 0;
      button.dataset.armed = String(seconds > 0);
      button.textContent = pending.get(id) === 'node-restart' ? '重启中…' : seconds > 0
        ? CONSOLE_RESTART_ARMED_TEXT + '(' + seconds + 's)' : local ? CONSOLE_RESTART_TEXT : '重启节点';
    };
    if (nodeRestartArm?.id === id) nodeRestartArm.paint = paint;
    paint();
    button.addEventListener('click', () => {
      if (button.disabled) return;
      const confirmed = nodeRestartArm?.id === id && nodeRestartArm.until > now();
      clearNodeRestartArm();
      if (confirmed) {
        void runUpdateAction(id, 'node-restart');
        return;
      }
      const tick = () => {
        if (!nodeRestartArm) return;
        if (nodeRestartArm.until <= now()) return clearNodeRestartArm();
        nodeRestartArm.paint();
        nodeRestartArm.timer = setTimeout(tick, 1000);
      };
      nodeRestartArm = { id, until: now() + 5000, timer: setTimeout(tick, 1000), paint };
      paint();
    });
    return button;
  };

  const appendNodeUpdate = (parent: HTMLElement, id: string, opts: { compactUninstalledLocal?: boolean } = {}) => {
    const info = versions.get(id);
    const compactLocal = opts.compactUninstalledLocal === true && id === LOCAL_NODE_ID;
    const strip = createNode(doc, 'div', 'agy-console-node-version-strip');
    if (compactLocal) {
      strip.append(
        createNode(doc, 'span', 'agy-update-meta', '插件 ' + versionText(info?.currentVersion, info?.currentCommit)),
        tag(environment(id)),
      );
      if (isLocalRemoteOnly()) strip.append(tag('仅远端模式'));
      if (info?.restartRequired || info?.updateAvailable !== undefined) strip.append(statusTag(id));
    } else {
      strip.append(createNode(doc, 'span', 'agy-update-meta',
        (id === LOCAL_NODE_ID ? '插件 ' : '节点 ') + versionText(info?.currentVersion, info?.currentCommit)),
        tag(environment(id)), agyTag(id), statusTag(id));
    }
    parent.append(strip);
    if (publicHttp(id)) {
      parent.append(createNode(doc, 'div', 'agy-console-error',
        '安全拦截：公网明文 HTTP 节点禁止远程更新或升级 agy，请改用 HTTPS 自签证书或 Tailscale。'));
    } else if (readOnly(id)) {
      if (info?.updateMode === 'docker-readonly') {
        if (compactLocal) {
          parent.append(createNode(doc, 'div', 'agy-update-banner', 'Docker 宿主机更新模式，请在宿主机执行更新命令。'));
        } else {
          const hint = createNode(doc, 'div', 'agy-update-banner', '当前目录只读，请在宿主机执行更新命令。');
          hint.append(copyCommand(id, '复制命令'));
          parent.append(hint);
        }
      } else if (info?.manualCommand || id !== LOCAL_NODE_ID) {
        if (compactLocal) {
          parent.append(createNode(doc, 'div', 'agy-update-banner', '当前目录只读，请在宿主机执行更新命令。'));
        } else {
          const hint = createNode(doc, 'div', 'agy-update-banner', '当前目录只读，请在宿主机执行更新命令。');
          hint.append(copyCommand(id, '复制命令'));
          parent.append(hint);
        }
      }
    }
    appendUpdateFeedback(parent, id);
  };

  const renderAdvancedView = (): void => {
    const header = createNode(doc, 'div', 'agy-adv-header');
    const heading = createNode(doc, 'div', 'agy-adv-header-left');
    const back = createButton(doc, 'agy-console-btn agy-console-nodes-back', CONSOLE_NODES_BACK_TEXT);
    back.dataset.agyAction = 'nodes-back';
    back.addEventListener('click', () => {
      controlSubView = 'main';
      clearNodeDeleteArm();
      clearUpgradeArm();
      leaveNodeView();
      render({ resetScroll: true });
    });
    heading.append(back, createNode(doc, 'span', 'agy-adv-title', CONSOLE_NODES_TITLE));
    header.append(heading);
    const nav = createNode(doc, 'div', 'agy-adv-nav');
    const pills = createNode(doc, 'div', 'agy-console-segmented agy-adv-nav-pills');
    for (const [group, label] of [
      ['nodes', '运行节点'], ['engine', '引擎与服务'],
    ] as const) {
      const active = group === advancedGroup;
      const button = createButton(doc, 'agy-console-segment' + (active ? ' is-active' : ''), label);
      button.dataset.agyAction = 'advanced-' + group;
      button.setAttribute('aria-pressed', String(active));
      if (group === 'nodes') {
        button.append(createNode(doc, 'span', 'agy-console-nodes-count-badge', String(knownIds().length)));
        appendUpdateDot(button, hasAnyOutdatedAgy(), knownIds().some(id => versions.get(id)?.updateAvailable));
      }
      button.addEventListener('click', () => {
        clearNodeDeleteArm();
        clearUpgradeArm();
        leaveNodeView();
        advancedGroup = group;
        render({ resetScroll: true });
      });
      pills.append(button);
    }
    nav.append(pills);
    body.append(header, nav);
    if (advancedGroup === 'engine') {
      if (allowLanAccess) body.append(renderServiceCard());
      body.append(renderPrefillCompatCard());
      if (engineModeSwitch) body.append(renderEngineModeCard());
      return;
    }
    const actions = createNode(doc, 'div', 'agy-adv-nav-actions');
    const addBtn = createButton(doc, 'agy-console-btn is-primary agy-console-nodes-add', CONSOLE_NODES_ADD_TEXT);
    addBtn.dataset.agyAction = 'nodes-add';
    addBtn.addEventListener('click', () => openNodeDialog('add'));
    actions.append(checkButton(), addBtn);
    nav.append(actions);
    const wrap = createNode(doc, 'div', 'agy-console-nodes-view');
    wrap.dataset.agyNodesView = 'true';

    if (nodesNotice) {
      const notice = createNode(
        doc,
        'p',
        'agy-console-nodes-notice ' + (nodesNotice.tone === 'ok' ? 'is-ok' : 'is-error'),
        nodesNotice.text,
      );
      notice.dataset.agyNodesNotice = nodesNotice.tone;
      wrap.append(notice);
    }

    const showZeroNodeBanner =
      noAvailableNodes &&
      remoteNodes.length === 0 &&
      !activeNodeAvailable &&
      !localNodeAvailable;
    if (showZeroNodeBanner) {
      wrap.append(
        createNode(doc, 'p', 'agy-console-node-empty-guidance', CONSOLE_NODES_EMPTY_GUIDANCE),
      );
    } else if (!activeNodeId || !activeNodeAvailable) {
      const selectPrompt = createNode(
        doc,
        'p',
        'agy-console-node-empty-guidance',
        '当前尚未启用可用运行节点，请在节点列表中点击目标节点的「切换」按钮手动启用。',
      );
      selectPrompt.dataset.agyNodeSelectPrompt = 'true';
      wrap.append(selectPrompt);
    }

    const list = createNode(doc, 'div', 'agy-console-nodes-list');

    // 1. 内置本地节点卡片（本机未安装 agy 时瘦身为紧凑极简状态行）
    if (localNode) {
      const localCard = createNode(
        doc,
        'section',
        'agy-console-card agy-console-node-card' +
          (activeNodeId === LOCAL_NODE_ID ? ' is-active' : '') +
          (!localNodeAvailable ? ' is-unavailable is-compact-uninstalled' : ''),
      );
      localCard.dataset.agyNodeId = LOCAL_NODE_ID;
      const localHead = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
      const localTitleGroup = createNode(doc, 'div', 'agy-console-node-title-group');
      localTitleGroup.append(
        createNode(doc, 'span', 'agy-console-card-title', '本地节点'),
        createNode(doc, 'span', 'agy-console-node-type-tag is-local', '本地'),
      );
      const localStatusText = !localNodeAvailable
        ? '本地未安装'
        : activeNodeId === LOCAL_NODE_ID
          ? '当前使用中'
          : '可用';
      const localStatusTone = !localNodeAvailable
        ? 'is-unavailable'
        : activeNodeId === LOCAL_NODE_ID
          ? 'is-active'
          : 'is-online';
      localHead.append(
        localTitleGroup,
        createNode(doc, 'span', 'agy-console-node-status-pill ' + localStatusTone, localStatusText),
      );
      const localBody = createNode(doc, 'div', 'agy-console-card-body');
      if (localAccountEmail) localBody.append(createNode(doc, 'p', 'agy-console-node-email', localAccountEmail));
      appendNodeUpdate(localBody, LOCAL_NODE_ID, { compactUninstalledLocal: !localNodeAvailable });
      if (!localNodeAvailable) {
        const localInfo = versions.get(LOCAL_NODE_ID);
        const compactButtons: HTMLElement[] = [];
        const localUpdateBtn = updateButton(LOCAL_NODE_ID);
        if (!localUpdateBtn.disabled) compactButtons.push(localUpdateBtn);
        const localRestartBtn = restartNodeButton(LOCAL_NODE_ID);
        if (!localRestartBtn.disabled) compactButtons.push(localRestartBtn);
        const manualCmd = String(localInfo?.manualCommand ?? '').trim();
        if (manualCmd || localInfo?.updateMode === 'docker-readonly') {
          compactButtons.push(copyCommand(LOCAL_NODE_ID, '复制更新命令', manualCmd || undefined));
        }
        if (compactButtons.length > 0) {
          const localActions = createNode(doc, 'div', 'agy-console-card-actions');
          localActions.append(...compactButtons);
          localBody.append(localActions);
        }
      } else {
        const localTest = nodeTestResults.get(LOCAL_NODE_ID);
        if (localTest) {
          localBody.append(
            createNode(
              doc,
              'p',
              'agy-console-node-test-line ' + (localTest.ok ? 'is-ok' : 'is-error'),
              formatNodeTestStatusText(localTest),
            ),
          );
        }
        const localActions = createNode(doc, 'div', 'agy-console-card-actions');
        const localTestBtn = createButton(
          doc,
          'agy-console-btn',
          nodeTestBusyIds.has(LOCAL_NODE_ID) ? '测试中…' : '测试',
        );
        localTestBtn.dataset.agyAction = 'node-test';
        localTestBtn.dataset.nodeId = LOCAL_NODE_ID;
        localTestBtn.disabled = nodeTestBusyIds.has(LOCAL_NODE_ID);
        localTestBtn.addEventListener('click', () => {
          void handleTestNodeById(LOCAL_NODE_ID);
        });

        const localSwitchBtn = createButton(
          doc,
          'agy-console-btn' + (activeNodeId === LOCAL_NODE_ID ? '' : ' is-primary'),
          nodeSwitchBusyId === LOCAL_NODE_ID
            ? '切换中…'
            : activeNodeId === LOCAL_NODE_ID
              ? '当前使用中'
              : '切换',
        );
        localSwitchBtn.dataset.agyAction = 'node-activate';
        localSwitchBtn.dataset.nodeId = LOCAL_NODE_ID;
        localSwitchBtn.disabled =
          activeNodeId === LOCAL_NODE_ID || !localNodeAvailable || Boolean(nodeSwitchBusyId);
        localSwitchBtn.addEventListener('click', () => {
          void handleActivateNode(LOCAL_NODE_ID, '本地节点');
        });

        const hideLocalAgyUpgrade = isLocalRemoteOnly();
        if (hideLocalAgyUpgrade) {
          localActions.append(localTestBtn, localSwitchBtn, updateButton(LOCAL_NODE_ID),
            restartNodeButton(LOCAL_NODE_ID));
        } else {
          localActions.append(localTestBtn, localSwitchBtn, updateButton(LOCAL_NODE_ID),
            upgradeButton(LOCAL_NODE_ID), restartNodeButton(LOCAL_NODE_ID));
        }
        localBody.append(localActions);
      }
      localCard.append(localHead, localBody);
      list.append(localCard);
    }

    // 2. 远端节点卡片列表
    const currentNow = now();
    for (const item of remoteNodes) {
      const isActive = activeNodeId === item.id;
      const testRes = nodeTestResults.get(item.id);
      const nodeCard = createNode(
        doc,
        'section',
        'agy-console-card agy-console-node-card' + (isActive ? ' is-active' : ''),
      );
      nodeCard.dataset.agyNodeId = item.id;

      const head = createNode(doc, 'div', 'agy-console-card-head agy-console-card-head-between');
      const titleGroup = createNode(doc, 'div', 'agy-console-node-title-group');
      titleGroup.append(
        createNode(doc, 'span', 'agy-console-card-title', item.name),
        createNode(doc, 'span', 'agy-console-node-type-tag is-remote', '远端'),
      );

      if (item.note) titleGroup.append(createNode(doc, 'span', 'agy-console-node-type-tag agy-console-node-note', item.note));

      let statusLabel = isActive ? '当前使用中' : '已配置';
      let statusClass = isActive ? 'is-active' : 'is-idle';
      if (testRes) {
        if (testRes.ok && testRes.reachable) {
          const latencyText =
            typeof testRes.latencyMs === 'number'
              ? '在线 · ' + String(Math.max(0, Math.trunc(testRes.latencyMs))) + 'ms'
              : '在线';
          statusLabel = isActive ? '当前使用中 · ' + latencyText : latencyText;
          statusClass = isActive ? 'is-active' : 'is-online';
        } else {
          statusLabel = testRes.errorCode === 'REMOTE_NODE_VERSION_MISMATCH' ? '协议不兼容' : '不可达';
          statusClass = 'is-error';
        }
      }
      head.append(
        titleGroup,
        createNode(doc, 'span', 'agy-console-node-status-pill ' + statusClass, statusLabel),
      );

      const nodeBody = createNode(doc, 'div', 'agy-console-card-body');
      if (item.lastKnownEmail) nodeBody.append(createNode(doc, 'p', 'agy-console-node-email', item.lastKnownEmail));
      nodeBody.append(
        createNode(doc, 'p', 'agy-console-node-endpoint', item.endpoint),
      );
      appendNodeUpdate(nodeBody, item.id);
      if (testRes) {
        nodeBody.append(
          createNode(
            doc,
            'p',
            'agy-console-node-test-line ' + (testRes.ok && testRes.reachable ? 'is-ok' : 'is-error'),
            formatNodeTestStatusText(testRes),
          ),
        );
        if (testRes.authState === 'unauthenticated' && !allowsRemoteWebLogin(item.endpoint)) {
          nodeBody.append(createRemoteLoginGuide());
        }
      }

      const cardActions = createNode(doc, 'div', 'agy-console-card-actions');
      const testBtn = createButton(
        doc,
        'agy-console-btn',
        nodeTestBusyIds.has(item.id) ? '测试中…' : '测试',
      );
      testBtn.dataset.agyAction = 'node-test';
      testBtn.dataset.nodeId = item.id;
      testBtn.disabled = nodeTestBusyIds.has(item.id);
      testBtn.addEventListener('click', () => {
        void handleTestNodeById(item.id);
      });

      const editBtn = createButton(doc, 'agy-console-btn', '编辑');
      editBtn.dataset.agyAction = 'node-edit';
      editBtn.dataset.nodeId = item.id;
      editBtn.addEventListener('click', () => {
        openNodeDialog('edit', item);
      });

      const switchBtn = createButton(
        doc,
        'agy-console-btn' + (isActive ? '' : ' is-primary'),
        nodeSwitchBusyId === item.id ? '切换中…' : isActive ? '当前使用中' : '切换',
      );
      switchBtn.dataset.agyAction = 'node-activate';
      switchBtn.dataset.nodeId = item.id;
      switchBtn.disabled = isActive || Boolean(nodeSwitchBusyId);
      switchBtn.addEventListener('click', () => {
        void handleActivateNode(item.id, item.name);
      });

      const armed = nodeDeleteArmedId === item.id && nodeDeleteArmedUntil > currentNow;
      const remainSec = armed
        ? Math.max(1, Math.ceil((nodeDeleteArmedUntil - currentNow) / 1000))
        : 0;
      const deleteBtn = createButton(
        doc,
        'agy-console-btn agy-console-node-delete',
        armed ? CONSOLE_NODES_DELETE_ARMED_TEXT + '(' + String(remainSec) + 's)' : '删除',
      );
      deleteBtn.dataset.agyAction = 'node-delete';
      deleteBtn.dataset.nodeId = item.id;
      deleteBtn.dataset.armed = armed ? 'true' : 'false';
      deleteBtn.addEventListener('click', () => {
        void handleDeleteRemoteNode(item.id);
      });
      nodeDeleteButtons.set(item.id, deleteBtn);

      cardActions.append(
        testBtn,
        editBtn,
        switchBtn,
        updateButton(item.id),
        upgradeButton(item.id),
        restartNodeButton(item.id),
        deleteBtn,
      );
      nodeBody.append(cardActions);
      nodeCard.append(head, nodeBody);
      list.append(nodeCard);
    }

    wrap.append(list);
    wrap.append(createNode(doc, 'p', 'agy-console-hint agy-console-nodes-footer', CONSOLE_NODES_FOOTER_NOTE));
    body.append(wrap);
  };

  const renderControlTab = (): void => {
    clearButton = null;
    keepAliveTextareaNode = null;
    keepAliveIntervalNode = null;
    keepAliveCounterNode = null;
    autoRefreshTurnsInputNode = null;
    autoRefreshContextInputNode = null;
    if (controlSubView === 'advanced') {
      renderAdvancedView();
      return;
    }
    body.append(
      ...renderDiagnosticBanners(),
      renderSessionCard(),
      renderAuthCard(),
      renderSessionPolicyCard(),
      renderNoticeCard(),
    );
    paintConfirmButtons();
  };

  /**
   * 「Debug 详细诊断日志」开关行（工具区首行，默认关闭）。
   *
   * 用原生 checkbox 承载真实状态（`checked` 即服务端回执值），
   * 动态文案一律走 `textContent`，绝不拼接任何 HTML 字符串。
   */
  function renderLogDebugToggle(): HTMLElement {
    const row = createNode(doc, 'div', 'agy-console-log-debug-toggle');
    row.append(
      createNode(doc, 'span', 'agy-console-log-debug-label', CONSOLE_LOG_DEBUG_TOGGLE_TEXT),
      createNode(doc, 'span', 'agy-console-log-debug-hint', CONSOLE_LOG_DEBUG_TOGGLE_HINT),
    );
    row.dataset.enabled = debugEnabled ? 'true' : 'false';
    if (debugToggling) row.setAttribute('aria-busy', 'true');

    const label = createNode(doc, 'label', 'agy-console-switch');
    if (debugToggling) label.title = CONSOLE_LOG_DEBUG_TOGGLE_BUSY_TEXT;
    const input = createNode(doc, 'input', 'agy-console-switch-input');
    input.type = 'checkbox';
    input.checked = debugEnabled;
    input.disabled = debugToggling;
    input.setAttribute('data-agy-action', 'log-debug-toggle');
    input.setAttribute(
      'aria-label',
      CONSOLE_LOG_DEBUG_TOGGLE_TEXT + '（' + CONSOLE_LOG_DEBUG_TOGGLE_HINT + '）',
    );
    input.addEventListener('change', () => {
      if (disposed || debugToggling) return;
      const next = Boolean((input as unknown as { checked?: boolean }).checked);
      void toggleDebugLog(next);
    });
    label.append(input, createNode(doc, 'span', 'agy-console-switch-track'));
    row.append(label);
    return row;
  }

  /** 「诊断日志」Tab：工具条（Debug 开关 + 级别筛选 + 刷新 / 复制报告 / 清空）+ 条目列表。 */
  function renderLogsTab(): void {
    const toolbar = createNode(doc, 'div', 'agy-console-log-toolbar');
    toolbar.append(renderLogDebugToggle());

    const filterGroup = createNode(doc, 'div', 'agy-console-pill-group agy-console-log-filters');
    filterGroup.setAttribute('role', 'group');
    for (const value of ['all', 'warn', 'error', 'debug'] as ConsoleLogLevelFilter[]) {
      const button = createButton(
        doc,
        'agy-console-pill' + (value === logLevelFilter ? ' is-active' : ''),
        CONSOLE_LOG_FILTER_LABELS[value],
      );
      button.dataset.value = value;
      button.setAttribute('aria-pressed', value === logLevelFilter ? 'true' : 'false');
      button.setAttribute('data-agy-action', 'log-filter');
      button.addEventListener('click', () => {
        if (disposed) return;
        const next = normalizeLogLevelFilter(value);
        if (next === logLevelFilter) return;
        logLevelFilter = next;
        // 切换筛选：只发这一条按需请求（绝不轮询）；无客户端时仅就地重绘高亮。
        if (client && typeof client.getAcpLogs === 'function') void loadLogs();
        else render();
      });
      filterGroup.append(button);
    }
    toolbar.append(filterGroup);

    const actions = createNode(doc, 'div', 'agy-console-log-actions');
    const refreshBtn = createButton(doc, 'agy-console-btn agy-console-log-refresh', CONSOLE_LOG_REFRESH_TEXT);
    refreshBtn.setAttribute('data-agy-action', 'log-refresh');
    refreshBtn.disabled = logsLoading;
    refreshBtn.addEventListener('click', () => {
      if (disposed || logsLoading) return;
      void loadLogs();
    });
    const copyBtn = createButton(
      doc,
      'agy-console-btn agy-console-log-copy',
      logsCopying ? CONSOLE_LOG_COPY_BUSY_TEXT : CONSOLE_LOG_COPY_TEXT,
    );
    copyBtn.setAttribute('data-agy-action', 'log-copy');
    copyBtn.disabled = logsCopying;
    copyBtn.addEventListener('click', () => {
      if (disposed || logsCopying) return;
      void copyLogsReport();
    });
    const clearBtn = createButton(
      doc,
      'agy-console-btn agy-console-log-clear',
      logsClearing ? CONSOLE_LOG_CLEAR_BUSY_TEXT : CONSOLE_LOG_CLEAR_TEXT,
    );
    clearBtn.setAttribute('data-agy-action', 'log-clear');
    clearBtn.disabled = logsClearing;
    clearBtn.addEventListener('click', () => {
      if (disposed || logsClearing) return;
      void clearLogs();
    });
    actions.append(refreshBtn, copyBtn, clearBtn);
    toolbar.append(actions);
    body.append(toolbar);

    const entries = visibleLogEntries();
    if (entries.length === 0) {
      body.append(
        createNode(
          doc,
          'p',
          'agy-console-hint agy-console-log-empty',
          logsLoading ? CONSOLE_LOG_LOADING_TEXT : CONSOLE_LOG_EMPTY_TEXT,
        ),
      );
      return;
    }

    const list = createNode(doc, 'div', 'agy-console-log-list');
    list.setAttribute('role', 'list');
    for (const entry of entries) {
      const item = renderLogItem(entry);
      item.setAttribute('role', 'listitem');
      list.append(item);
    }
    body.append(list);
    // 本 Tab 零定时器：只在切到该 Tab、点击「刷新」、切换筛选与「清空」后按需请求。
  }
  /* ---------------- 第 5 页签：提示词编排（数据与交互） ---------------- */

  /** 三个分区的固定顺序（渲染 / 遍历共用）。 */
  const PROMPT_SECTIONS: readonly PromptLayerSection[] = [
    'agents',
    'systemPrompt',
    'tail',
  ];

  const promptConfigOrEmpty = (): AcpPromptLayersConfig =>
    promptConfig ?? createEmptyPromptLayersConfig();

  const formatPromptBytes = (bytes: unknown): string => {
    const numeric = Number(bytes);
    const safe = Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
    return safe.toLocaleString('en-US') + ' B';
  };

  const formatPromptAgentsBytes = (bytes: unknown): string => {
    const numeric = Number(bytes);
    const safe = Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
    return (
      safe.toLocaleString('en-US') +
      ' / ' +
      AGENTS_MD_MAX_BYTES.toLocaleString('en-US') +
      ' B'
    );
  };

  const promptItems = (section: PromptLayerSection): PromptLayerItem[] => {
    const cfg = promptConfigOrEmpty();
    if (section === 'agents') return cfg.agents;
    if (section === 'systemPrompt') return cfg.systemPrompt;
    return cfg.tail.ownItems;
  };

  const promptSectionName = (section: PromptLayerSection): string =>
    CONSOLE_PROMPTS_SECTION_TITLES[section];

  /** 深拷贝一份配置，后续所有变更都在副本上完成。 */
  const clonePromptConfig = (
    source: AcpPromptLayersConfig,
  ): AcpPromptLayersConfig => ({
    version: 1,
    agents: source.agents.map((item) => ({ ...item })),
    systemPrompt: source.systemPrompt.map((item) => ({ ...item })),
    tail: {
      mode: source.tail.mode,
      intervalTurns: source.tail.intervalTurns,
      includeFullPreset: source.tail.includeFullPreset === true,
      refs: source.tail.refs.map((ref) => ({ ...ref })),
      ownItems: source.tail.ownItems.map((item) => ({ ...item })),
    },
    rawPassthrough: {
      agents: source.rawPassthrough.agents
        ? { ...source.rawPassthrough.agents }
        : null,
      systemPrompt: source.rawPassthrough.systemPrompt
        ? { ...source.rawPassthrough.systemPrompt }
        : null,
      tail: source.rawPassthrough.tail ? { ...source.rawPassthrough.tail } : null,
    },
    toolPrompts: normalizeToolPromptItems(source.toolPrompts),
    ...(resolveToolPromptMode(source.toolPromptMode) !== 'standard'
      ? { toolPromptMode: resolveToolPromptMode(source.toolPromptMode) }
      : {}),
    ...(resolveToolPromptReadPolicy(source.toolPromptReadPolicy) !== 'always'
      ? { toolPromptReadPolicy: resolveToolPromptReadPolicy(source.toolPromptReadPolicy) }
      : {}),
  });

  /** 用「实际生效」的三区文本复位 Raw 快照（排除自动追加的工具目录，防止 Raw 编辑器吞并重复目录）。 */
  const resetPromptRawDrafts = (): void => {
    const compiled = getEffectiveCompiled({
      ...promptConfigOrEmpty(),
      toolPrompts: [],
    });
    promptRawBase = {
      agents: compiled.agents,
      systemPrompt: compiled.systemPrompt,
      tail: compiled.tail,
    };
    promptRawDraft = {
      agents: compiled.agents,
      systemPrompt: compiled.systemPrompt,
      tail: compiled.tail,
    };
  };

  /** 当前是否处于「自由编辑且确有未保存改动」的状态。 */
  const isPromptRawDirty = (): boolean =>
    promptRawTakeover &&
    PROMPT_SECTIONS.some(
      (section) => promptRawDraft[section] !== promptRawBase[section],
    );

  const readablePromptError = (error: unknown, fallback: string): string => {
    if (error && typeof error === 'object') {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim()) return message.trim();
    }
    return fallback;
  };

  /** 服务端原始载荷里是否**明确**带上了某个字段（区分「false」与「老服务端没说」）。 */
  const hasPromptPayloadField = (source: unknown, key: string): boolean => {
    if (!source || typeof source !== 'object') return false;
    try {
      return Object.prototype.hasOwnProperty.call(source, key);
    } catch {
      return false;
    }
  };

  /* ---------------- 会话作用域：纯判定辅助 ---------------- */

  /**
   * 当前是否处于某具体对话的「跟随全局默认」只读预览态。
   *
   * 精确定义：只有明确落在具体对话作用域，且服务端表明该对话**尚未**
   * 单独定制时才成立。老服务端 / 老 mock 没有多对话字段时一律按传统
   * 单套可编辑模式处理，绝不让既有 UI 单测被锁成只读。
   */
  const isPromptFollowingGlobal = (): boolean =>
    promptScope === 'chat' &&
    Boolean(promptScopeChatKey) &&
    promptScopeHasOverride !== true;

  /** 跟随全局时三区只读预览：结构化编辑一律就地拦阻（UI 同时会禁用按钮）。 */
  const isPromptEditingLocked = (): boolean => isPromptFollowingGlobal();

  /**
   * 是否允许乐观点亮「↻ 换新会话生效」。
   *
   * 三条硬规则（顺序即优先级）：
   * 1. 服务端明确下发 `hasActiveSession` 时**只信它**：大厅 / 首轮未发
   *    （false）绝不点亮，有活跃会话（true）才允许乐观置脏；
   * 2. 老服务端没有该字段、但明确说「不需要刷新」时同样不点亮；
   * 3. 更老的 mock 两者都没有：仅在确实存在会话 ID 时按传统行为乐观点亮。
   */
  const canPromptPromptSessionRefresh = (): boolean => {
    if (promptScopeHasActiveSessionKnown) return promptScopeHasActiveSession === true;
    if (promptSysServerKnown && promptSysServerValue !== true) return false;
    return Boolean(currentSessionId);
  };

  /** 占位聊天键判定：酒馆大厅 / 缺省占位键一律按「未进对话」处理。 */
  const isPlaceholderPromptChatKey = (raw: unknown): boolean => {
    const key = String(raw ?? '').trim();
    if (!key) return true;
    const lower = key.toLowerCase();
    return (
      lower === 'default' ||
      lower === '__global__' ||
      key === CONSOLE_PROMPTS_SCOPE_ACTIVE_FALLBACK_LABEL ||
      key === '未打开对话'
    );
  };

  /** 读取当前真实打开的酒馆对话键（大厅态恒返回空串，绝不冒出幽灵「当前对话」）。 */
  const resolvePromptActiveChatKey = (): string => {
    let raw = '';
    if (typeof options.resolvePromptActiveChatKey === 'function') {
      try {
        raw = String(options.resolvePromptActiveChatKey() ?? '').trim();
      } catch {
        raw = '';
      }
    } else {
      raw = resolveKeepAliveChatKey();
    }
    return isPlaceholderPromptChatKey(raw) ? '' : raw;
  };

  /** 把 `角色名::存档名` 格式化为清爽下拉标题（同角色多存档带精简日期时间）。 */
  const formatPromptChatKeyLabel = (chatKey: string): string => {
    const key = String(chatKey ?? '').trim();
    if (!key) return '';
    const sep = key.indexOf('::');
    if (sep < 0) return key;
    const name = key.slice(0, sep).trim();
    const rawId = key.slice(sep + 2).trim();
    if (!name) return rawId || key;
    if (!rawId || rawId === name) return name;
    let suffix = rawId;
    const dupPrefix = name + ' - ';
    if (suffix.startsWith(dupPrefix)) {
      suffix = suffix.slice(dupPrefix.length).trim();
    }
    const timeMatch = suffix.match(
      /^(\d{4}-\d{2}-\d{2})@(\d{2})h(\d{2})m(?:\d{2}s(?:\d+ms)?)?$/,
    );
    if (timeMatch) {
      suffix = timeMatch[1] + ' ' + timeMatch[2] + ':' + timeMatch[3];
    }
    return suffix ? name + ' · ' + suffix : name;
  };

  /** 会话键对应的展示名（优先酒馆最近列表 / 服务端标题，其次自动美化 `chatKey`）。 */
  const promptScopeChatLabel = (chatKey: string): string => {
    const key = String(chatKey ?? '').trim();
    if (!key) return '';
    const recent = promptRecentChats.find((entry) => entry.chatKey === key);
    if (recent && recent.label.trim()) return recent.label.trim();
    const found = promptScopeOptions.find((option) => option.chatKey === key);
    if (found && found.label.trim() && found.label.trim() !== key) {
      return found.label.trim();
    }
    const formatted = formatPromptChatKeyLabel(key);
    if (formatted) return formatted;
    return key === resolvePromptActiveChatKey()
      ? CONSOLE_PROMPTS_SCOPE_ACTIVE_FALLBACK_LABEL
      : CONSOLE_PROMPTS_SCOPE_PICKED_FALLBACK_LABEL;
  };

  /** 静默按需刷新酒馆真实最近聊天列表（只在打开提示词页签时触发一次，零轮询）。 */
  const refreshPromptRecentChats = (): void => {
    if (disposed || promptRecentChatsLoading) return;
    if (typeof options.listPromptScopeChats !== 'function') return;
    const generation = promptGeneration;
    promptRecentChatsLoading = true;
    void Promise.resolve(options.listPromptScopeChats())
      .then((items) => {
        if (disposed || generation !== promptGeneration) return;
        promptRecentChatsLoading = false;
        if (!Array.isArray(items)) return;
        const cleaned: Array<{ chatKey: string; label: string }> = [];
        const seen = new Set<string>();
        for (const item of items) {
          const chatKey = String(item?.chatKey ?? '').trim();
          if (!chatKey || isPlaceholderPromptChatKey(chatKey) || seen.has(chatKey)) continue;
          seen.add(chatKey);
          const label =
            String(item?.label ?? '').trim() || formatPromptChatKeyLabel(chatKey);
          cleaned.push({ chatKey, label });
        }
        promptRecentChats = cleaned;
        if (opened && activeTab === 'prompts') render();
      })
      .catch(() => {
        if (generation === promptGeneration) promptRecentChatsLoading = false;
      });
  };

  /** 下拉框当前值（`global` 或 `chat:<chatKey>`）。 */
  const promptScopeSelectValue = (): string =>
    promptScope === 'chat' && promptScopeChatKey
      ? 'chat:' + promptScopeChatKey
      : 'global';

  /** 下拉框选项文案：当前对话前缀 + 标题 + 已定制标记。 */
  const formatPromptScopeOptionLabel = (
    option: AcpPromptLayersChatScopeOption,
  ): string =>
    (option.isActive ? CONSOLE_PROMPTS_SCOPE_ACTIVE_PREFIX : '') +
    (option.label.trim() || formatPromptChatKeyLabel(option.chatKey) || option.chatKey) +
    (option.hasOverride ? ' · ' + CONSOLE_PROMPTS_SCOPE_CUSTOM_BADGE : '');

  /**
   * 构造下拉框候选：合并「当前真实对话 → 服务端已定制对话 → 酒馆全部最近对话」，
   * 绝不纳入 `default` 等占位键，且优先使用清爽可读标题。
   */
  const promptScopeMenuOptions = (): AcpPromptLayersChatScopeOption[] => {
    const map = new Map<string, AcpPromptLayersChatScopeOption>();
    const activeKey = resolvePromptActiveChatKey();
    const recentLabelByKey = new Map<string, string>();
    for (const recent of promptRecentChats) {
      if (recent.chatKey && recent.label) recentLabelByKey.set(recent.chatKey, recent.label);
    }

    const upsert = (entry: AcpPromptLayersChatScopeOption): void => {
      const chatKey = String(entry.chatKey ?? '').trim();
      if (!chatKey || isPlaceholderPromptChatKey(chatKey)) return;
      const preferredLabel =
        recentLabelByKey.get(chatKey) ||
        (entry.label.trim() && entry.label.trim() !== chatKey ? entry.label.trim() : '') ||
        formatPromptChatKeyLabel(chatKey);
      const existing = map.get(chatKey);
      if (existing) {
        existing.hasOverride = existing.hasOverride || entry.hasOverride === true;
        existing.isActive = existing.isActive || entry.isActive === true || chatKey === activeKey;
        existing.hasActiveSession =
          existing.hasActiveSession || entry.hasActiveSession === true;
        if (preferredLabel && existing.label === chatKey) {
          existing.label = preferredLabel;
        }
        return;
      }
      map.set(chatKey, {
        chatKey,
        label: preferredLabel || chatKey,
        hasOverride: entry.hasOverride === true,
        isActive: entry.isActive === true || (Boolean(activeKey) && chatKey === activeKey),
        hasActiveSession: entry.hasActiveSession === true,
      });
    };

    for (const option of promptScopeOptions) {
      upsert({
        chatKey: option.chatKey,
        label: option.label,
        hasOverride: option.hasOverride === true,
        isActive: option.isActive === true,
        hasActiveSession: option.hasActiveSession === true,
      });
    }
    for (const recent of promptRecentChats) {
      upsert({
        chatKey: recent.chatKey,
        label: recent.label,
        hasOverride: false,
        isActive: Boolean(activeKey) && recent.chatKey === activeKey,
        hasActiveSession: false,
      });
    }
    if (
      promptScope === 'chat' &&
      promptScopeChatKey &&
      !isPlaceholderPromptChatKey(promptScopeChatKey)
    ) {
      upsert({
        chatKey: promptScopeChatKey,
        label: promptScopeChatLabel(promptScopeChatKey),
        hasOverride: promptScopeHasOverride === true,
        isActive: Boolean(activeKey) && promptScopeChatKey === activeKey,
        hasActiveSession: promptScopeHasActiveSession === true,
      });
    }
    if (activeKey) {
      upsert({
        chatKey: activeKey,
        label: promptScopeChatLabel(activeKey),
        hasOverride:
          activeKey === promptScopeChatKey && promptScopeHasOverride === true,
        isActive: true,
        hasActiveSession:
          activeKey === promptScopeChatKey && promptScopeHasActiveSession === true,
      });
    }

    return Array.from(map.values()).sort((left, right) => {
      if (left.isActive !== right.isActive) return left.isActive ? -1 : 1;
      if (left.hasOverride !== right.hasOverride) return left.hasOverride ? -1 : 1;
      return 0;
    });
  };

  /** 把服务端载荷落进本地状态（三区 Raw 快照随之复位）。 */
  const applyPromptPayload = (payload: AcpPromptLayersApiPayload | null): void => {
    const safe = payload ?? normalizeAcpPromptLayersPayload(null);
    promptLoadedNodeKey = activeNodeId;
    promptConfig = safe.config;
    promptLibraryScopeDir =
      typeof safe.promptLibraryScopeDir === 'string' ? safe.promptLibraryScopeDir.trim() : '';
    promptGuardrailText = String(safe.guardrailText ?? '').trim();
    promptTailPending = safe.pendingManualTrigger === true;
    // 服务端回执是唯一真相源：明确下发的两个布尔字段逐值采纳。
    promptSysServerKnown = hasPromptPayloadField(
      payload,
      'systemPromptNeedsSessionRefresh',
    );
    promptSysServerValue = safe.systemPromptNeedsSessionRefresh === true;
    promptSysDirty = promptSysServerValue;
    promptScopeHasActiveSessionKnown = hasPromptPayloadField(
      payload,
      'hasActiveSession',
    );
    promptScopeHasActiveSession = safe.hasActiveSession === true;
    // 大厅 / 首轮未发（明确 hasActiveSession === false）：任何情况下都不亮。
    if (promptScopeHasActiveSessionKnown && !promptScopeHasActiveSession) {
      promptSysDirty = false;
    }
    const scopeAware = safe.scope !== undefined || safe.chatScopes !== undefined;
    if (scopeAware) promptScopeMultiChatCapable = true;
    if (Array.isArray(safe.chatScopes)) promptScopeOptions = safe.chatScopes;
    if (safe.hasOverride !== undefined) {
      promptScopeHasOverride = safe.hasOverride === true;
    } else if (!scopeAware) {
      // 老服务端 / 老 mock：没有任何多对话字段 → 传统单套可编辑模式。
      promptScopeHasOverride = true;
    }
    // 跟随全局只读预览态下绝不允许停留在 Raw 自由编辑（防误改全局）。
    if (isPromptFollowingGlobal()) promptRawTakeover = false;
    promptLoaded = true;
    promptRawNotice = null;
    resetPromptRawDrafts();
    syncPromptRawLiveNodes();
    try {
      options.onPromptLayersUpdated?.(safe);
    } catch {
      // 回调异常绝不影响界面渲染。
    }
  };

  /** 按需读取一次提示词编排（首次切到该页签 / 切聊重载 / 人类点「重试」时调用）。 */
  const loadPromptLayers = async (force = false): Promise<void> => {
    if (disposed) return;
    if (!force && promptLoading) return;
    if (promptConfig && !force) return;
    const fetcher =
      client && typeof client.fetchPromptLayers === 'function'
        ? client.fetchPromptLayers
        : null;
    if (!fetcher) {
      promptLoadError = CONSOLE_PROMPTS_LOAD_FAILED_TEXT;
      if (opened && activeTab === 'prompts') render();
      return;
    }
    const seq = ++promptLoadSeq;
    promptLoading = true;
    promptLoadError = '';
    if (opened && activeTab === 'prompts') render();
    let failure = '';
    // 请求按「当前选中的作用域」发出：具体对话带 scope + chatKey，全局默认不带参数
    //（与旧调用逐字节一致，绝不因为新增下拉框而改变全局默认的请求形态）。
    const requestScope: PromptLayersScope = promptScope;
    const chatKey = requestScope === 'chat' ? promptScopeChatKey : '';
    let staleByChatSwitch = false;
    try {
      const payload = chatKey
        ? await fetcher.call(client, { scope: 'chat', chatKey })
        : await fetcher.call(client);
      if (disposed || seq !== promptLoadSeq) return;
      // 只按「本次请求发出时的作用域状态」判迟到：人类可能刻意切到别的对话
      // 浏览 / 定制，绝不能因为与当前活跃酒馆对话不同就判为过期而无限重载。
      if (
        promptScope !== requestScope ||
        (requestScope === 'chat' && promptScopeChatKey !== chatKey)
      ) {
        staleByChatSwitch = true;
      } else {
        applyPromptPayload(payload);
      }
    } catch (error) {
      if (disposed || seq !== promptLoadSeq) return;
      failure = readablePromptError(error, CONSOLE_PROMPTS_LOAD_FAILED_TEXT);
    }
    if (disposed || seq !== promptLoadSeq) return;
    promptLoading = false;
    if (staleByChatSwitch) {
      void loadPromptLayers(true);
      return;
    }
    promptLoadError = failure;
    if (opened && activeTab === 'prompts') render();
  };

  /**
   * 首次进入「提示词编排」时的默认选中（严格按用户确认的行为）：
   * - 已进某个酒馆对话 → 默认选中该对话（已定制直接进专属编辑；未定制展示
   *   「跟随全局默认」状态条 + 只读预览，防止误改全局）；
   * - 停在酒馆大厅（未进对话）→ 默认选中「全局默认」。
   */
  const applyDefaultPromptScope = (): void => {
    const activeKey = resolvePromptActiveChatKey();
    promptScope = activeKey ? 'chat' : 'global';
    promptScopeChatKey = activeKey ? activeKey : '';
    promptScopeHasOverride = false;
    promptScopeHasActiveSession = false;
    promptScopeHasActiveSessionKnown = false;
  };

  function invalidatePromptLayers(): void {
    if (disposed) return;
    ++promptGeneration;
    ++promptLoadSeq;
    promptLoadedNodeKey = null;
    promptConfig = null;
    promptLoaded = promptLoading = promptSaving = false;
    promptLoadError = promptLibraryScopeDir = promptGuardrailText = '';
    promptNotice = promptRawNotice = null;
    promptScopeOptions = [];
    promptRecentChats = [];
    promptRecentChatsLoading = promptScopeBusy = promptScopeMultiChatCapable = false;
    promptScopeUserPinned = false;
    applyDefaultPromptScope();
    promptSysDirty = promptSysServerKnown = promptSysServerValue = false;
    promptTailPending = promptTailBusy = promptRefreshing = false;
    promptGuardVisible = promptRawTakeover = promptUnsavedOpen = false;
    promptUnsavedError = '';
    promptPendingLeave = promptPassthroughConfirm = null;
    promptDialog = promptToolDialog = promptToolImportDialog = null;
    clearPromptDiscardArm();
    clearPromptScopeResetArm();
    clearPromptToolDeleteArm();
    closePromptInfo();
    resetPromptRawDrafts();
    if (opened && activeTab === 'prompts') ensurePromptLayersLoaded();
  }

  function canWritePromptLayers(): boolean {
    if (promptLoadedNodeKey === activeNodeId && promptConfig && (localNode || activeNodeId)) return true;
    toast('运行节点已切换，已阻止保存，正在重新加载提示词。');
    invalidatePromptLayers();
    return false;
  }

  const ensurePromptLayersLoaded = (): void => {
    refreshPromptRecentChats();
    if (promptLoading || promptConfig || promptLoadError) return;
    // 人类手动在下拉框切过会话：重开页签 / 重试时绝不把选择跳回默认。
    if (!promptScopeUserPinned) applyDefaultPromptScope();
    void loadPromptLayers();
  };

  /**
   * 乐观保存：先本地生效并立即重绘，服务端拒绝时整体回滚并给出可读提示。
   *
   * 红线：任何一次失败都绝不静默丢数据；提示只包含服务端可读文案与字节数。
   */
  const persistPromptConfig = async (
    next: AcpPromptLayersConfig,
    successText = '',
  ): Promise<boolean> => {
    if (disposed || !canWritePromptLayers()) return false;
    const generation = promptGeneration;
    const previous = promptConfig;
    promptConfig = next;
    promptSaving = true;
    promptNotice = null;
    if (opened && activeTab === 'prompts') render();
    let saved = false;
    let failure = '';
    // 保存必须落在当前选中的作用域：具体对话 → 只为该对话写覆盖；
    // 全局默认 → 保持既有「不带作用域」的请求形态。
    const requestScope: PromptLayersScope = promptScope;
    const chatKey = requestScope === 'chat' ? promptScopeChatKey : '';
    const chatLabel = chatKey ? promptScopeChatLabel(chatKey) : '';
    try {
      const saver =
        client && typeof client.savePromptLayers === 'function'
          ? client.savePromptLayers
          : null;
      if (!saver) throw new Error(CONSOLE_PROMPTS_SAVE_FAILED_TEXT);
      const payload = chatKey
        ? await saver.call(client, next, {
            scope: 'chat',
            chatKey,
            ...(chatLabel ? { chatLabel } : {}),
          })
        : await saver.call(client, next);
      if (disposed || generation !== promptGeneration) return false;
      const applied = normalizeAcpPromptLayersPayload(payload);
      promptConfig = applied.config;
      if (typeof applied.promptLibraryScopeDir === 'string' && applied.promptLibraryScopeDir.trim()) {
        promptLibraryScopeDir = applied.promptLibraryScopeDir.trim();
      }
      promptTailPending = applied.pendingManualTrigger === true;
      try {
        options.onPromptLayersUpdated?.(applied);
      } catch {
        // 回调异常绝不影响保存流程。
      }
      // 作用域相关字段同步（绝不改变人类当前的下拉选择）。
      // 注意：回执缺字段时保留此前已知的会话事实，绝不把「老服务端没说」误判成「没有会话」。
      if (hasPromptPayloadField(payload, 'hasActiveSession')) {
        promptScopeHasActiveSessionKnown = true;
        promptScopeHasActiveSession = applied.hasActiveSession === true;
      }
      if (hasPromptPayloadField(payload, 'systemPromptNeedsSessionRefresh')) {
        promptSysServerKnown = true;
        promptSysServerValue = applied.systemPromptNeedsSessionRefresh === true;
        // 服务端回执永远是最终真相源。
        promptSysDirty = promptSysServerValue;
      }
      // 明确没有活跃会话（大厅 / 首轮未发）：回执一律把脏标记压回 false。
      if (promptScopeHasActiveSessionKnown && !promptScopeHasActiveSession) {
        promptSysDirty = false;
      }
      if (applied.scope !== undefined || applied.chatScopes !== undefined) {
        promptScopeMultiChatCapable = true;
      }
      if (Array.isArray(applied.chatScopes)) {
        promptScopeOptions = applied.chatScopes;
      }
      if (applied.hasOverride !== undefined) {
        promptScopeHasOverride = applied.hasOverride === true;
      }
      saved = true;
    } catch (error) {
      failure = readablePromptError(error, CONSOLE_PROMPTS_SAVE_FAILED_TEXT);
    }
    if (disposed || generation !== promptGeneration) return false;
    promptSaving = false;
    if (!saved) {
      promptConfig = previous;
      promptNotice = { tone: 'error', text: failure };
      toast(failure);
      if (opened && activeTab === 'prompts') render();
      return false;
    }
    promptNotice = successText ? { tone: 'ok', text: successText } : null;
    resetPromptRawDrafts();
    if (opened && activeTab === 'prompts') render();
    return true;
  };

  /* ---------------- 三区条目操作（启用 / 排序 / 删除 / 引用） ---------------- */

  /** 某分区当前是否存在 Raw 未识别直通块。 */
  const hasPromptRawPassthrough = (section: PromptLayerSection): boolean =>
    Boolean(promptConfigOrEmpty().rawPassthrough[section]);

  /**
   * 结构化修改守卫：若本区存在未识别游离内容，先弹出控制台确认框（取消 / 去 Raw 检查 / 确认并清理），
   * 绝不静默丢弃游离文本；没有游离内容时零干扰直接执行。
   */
  const runWithPromptPassthroughGuard = (
    section: PromptLayerSection,
    apply: () => void,
  ): void => {
    if (!hasPromptRawPassthrough(section)) {
      apply();
      return;
    }
    closePromptInfo();
    promptUnsavedOpen = false;
    promptUnsavedError = '';
    promptPassthroughConfirm = { section, apply };
    if (opened && activeTab === 'prompts') render();
  };

  const togglePromptItem = (section: PromptLayerSection, itemId: string): void => {
    if (isPromptEditingLocked()) return;
    const apply = (): void => {
      const next = clonePromptConfig(promptConfigOrEmpty());
      const list =
        section === 'agents'
          ? next.agents
          : section === 'systemPrompt'
            ? next.systemPrompt
            : next.tail.ownItems;
      const item = list.find((entry) => entry.id === itemId);
      if (!item) return;
      item.enabled = !item.enabled;
      // 只有「确有活跃 ACP 会话」时才乐观点亮换新提示：
      // 大厅 / 首轮未发 / 服务端明确说不需要刷新的场景一律不亮。
      if (section === 'systemPrompt' && canPromptPromptSessionRefresh()) {
        promptSysDirty = true;
      }
      // 手工启用 / 停用后，该区不再按 Raw 原样直发（与原型逐字一致）。
      next.rawPassthrough[section] = null;
      void persistPromptConfig(next);
    };
    runWithPromptPassthroughGuard(section, apply);
  };

  const movePromptItem = (
    section: PromptLayerSection,
    itemId: string,
    delta: number,
  ): void => {
    if (isPromptEditingLocked()) return;
    const currentList = promptItems(section);
    const currentIndex = currentList.findIndex((entry) => entry.id === itemId);
    const currentTarget = currentIndex + delta;
    if (currentIndex < 0 || currentTarget < 0 || currentTarget >= currentList.length) return;
    const apply = (): void => {
      const next = clonePromptConfig(promptConfigOrEmpty());
      const list =
        section === 'agents'
          ? next.agents
          : section === 'systemPrompt'
            ? next.systemPrompt
            : next.tail.ownItems;
      const index = list.findIndex((entry) => entry.id === itemId);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= list.length) return;
      const current = list[index];
      const swapped = list[target];
      if (!current || !swapped) return;
      list[index] = swapped;
      list[target] = current;
      // 只有「确有活跃 ACP 会话」时才乐观点亮换新提示：
      // 大厅 / 首轮未发 / 服务端明确说不需要刷新的场景一律不亮。
      if (section === 'systemPrompt' && canPromptPromptSessionRefresh()) {
        promptSysDirty = true;
      }
      next.rawPassthrough[section] = null;
      void persistPromptConfig(next);
    };
    runWithPromptPassthroughGuard(section, apply);
  };

  const deletePromptItem = (section: PromptLayerSection, itemId: string): void => {
    if (isPromptEditingLocked()) return;
    if (!promptItems(section).some((entry) => entry.id === itemId)) return;
    const apply = (): void => {
      const next = clonePromptConfig(promptConfigOrEmpty());
      const list =
        section === 'agents'
          ? next.agents
          : section === 'systemPrompt'
            ? next.systemPrompt
            : next.tail.ownItems;
      const index = list.findIndex((entry) => entry.id === itemId);
      if (index < 0) return;
      const removed = list[index];
      list.splice(index, 1);
      // 删除头部条目：自动清理尾部对它的全部引用（绝不留下悬空引用）。
      if (section !== 'tail') {
        next.tail.refs = next.tail.refs.filter(
          (ref) => !(ref.source === section && ref.itemId === itemId),
        );
      }
      // 只有「确有活跃 ACP 会话」时才乐观点亮换新提示：
      // 大厅 / 首轮未发 / 服务端明确说不需要刷新的场景一律不亮。
      if (section === 'systemPrompt' && canPromptPromptSessionRefresh()) {
        promptSysDirty = true;
      }
      next.rawPassthrough[section] = null;
      if (promptDialog && promptDialog.mode === 'edit' && promptDialog.itemId === itemId) {
        promptDialog = null;
      }
      const name = (removed?.name ?? '').trim() || CONSOLE_PROMPTS_UNTITLED_TEXT;
      void persistPromptConfig(next, CONSOLE_PROMPTS_DELETED_PREFIX + name);
    };
    runWithPromptPassthroughGuard(section, apply);
  };

  const togglePromptReference = (
    source: TailRefSource,
    itemId: string,
  ): void => {
    if (isPromptEditingLocked()) return;
    const next = clonePromptConfig(promptConfigOrEmpty());
    const index = next.tail.refs.findIndex(
      (ref) => ref.source === source && ref.itemId === itemId,
    );
    if (index >= 0) next.tail.refs.splice(index, 1);
    else next.tail.refs.push({ source, itemId, style: 'anchor' });
    void persistPromptConfig(next);
  };

  const togglePromptRefStyle = (
    source: TailRefSource,
    itemId: string,
  ): void => {
    if (isPromptEditingLocked()) return;
    const next = clonePromptConfig(promptConfigOrEmpty());
    const ref = next.tail.refs.find(
      (entry: TailPromptRef) => entry.source === source && entry.itemId === itemId,
    );
    if (!ref) return;
    ref.style = ref.style === 'anchor' ? 'full' : 'anchor';
    void persistPromptConfig(next);
  };

  const pickPromptTailMode = (mode: TailTriggerMode): void => {
    if (isPromptEditingLocked()) return;
    const next = clonePromptConfig(promptConfigOrEmpty());
    if (next.tail.mode === mode) return;
    next.tail.mode = mode;
    if (mode === 'interval') {
      const current = next.tail.intervalTurns;
      next.tail.intervalTurns = Math.min(
        TAIL_INTERVAL_MAX,
        Math.max(TAIL_INTERVAL_MIN, current),
      );
    }
    void persistPromptConfig(next);
  };

  /**
   * 切换「同时重灌酒馆完整预设」并立即保存。
   *
   * 走既有 {@link persistPromptConfig}：乐观更新 + 立即调用 savePromptLayers，
   * 服务端拒绝时整体回滚并 toast 可读提示。
   */
  const togglePromptTailFullPreset = (): void => {
    if (disposed || isPromptEditingLocked()) return;
    const next = clonePromptConfig(promptConfigOrEmpty());
    next.tail.includeFullPreset = next.tail.includeFullPreset !== true;
    void persistPromptConfig(next);
  };

  const updatePromptInterval = (value: unknown): void => {
    if (isPromptEditingLocked()) return;
    const numeric = Number(value);
    const clamped = Number.isFinite(numeric)
      ? Math.min(TAIL_INTERVAL_MAX, Math.max(TAIL_INTERVAL_MIN, Math.trunc(numeric)))
      : TAIL_INTERVAL_DEFAULT;
    const next = clonePromptConfig(promptConfigOrEmpty());
    if (next.tail.intervalTurns === clamped) return;
    next.tail.intervalTurns = clamped;
    void persistPromptConfig(next);
  };

  /* ---------------- 「丢弃未识别内容」原地二次确认 ---------------- */

  const clearPromptDiscardArm = (): void => {
    promptDiscardArmedSection = null;
    if (promptDiscardTimer !== null) {
      clearTimeout(promptDiscardTimer);
      promptDiscardTimer = null;
    }
  };

  const onPromptDiscardClick = (section: PromptLayerSection): void => {
    if (disposed) return;
    if (promptDiscardArmedSection === section) {
      clearPromptDiscardArm();
      const next = discardRawPassthrough(promptConfigOrEmpty(), section);
      // 只有「确有活跃 ACP 会话」时才乐观点亮换新提示：
      // 大厅 / 首轮未发 / 服务端明确说不需要刷新的场景一律不亮。
      if (section === 'systemPrompt' && canPromptPromptSessionRefresh()) {
        promptSysDirty = true;
      }
      void persistPromptConfig(next, CONSOLE_PROMPTS_DISCARD_DONE_TEXT);
      return;
    }
    clearPromptDiscardArm();
    promptDiscardArmedSection = section;
    promptDiscardTimer = setTimeout(() => {
      promptDiscardTimer = null;
      if (disposed) return;
      promptDiscardArmedSection = null;
      if (opened && activeTab === 'prompts') render();
    }, CONSOLE_PROMPTS_DISCARD_WINDOW_MS);
    render();
  };

  /* ---------------- 尾部「⚡ 下轮触发」（再次点击取消预约） ---------------- */

  const triggerPromptTail = async (): Promise<void> => {
    if (disposed || promptTailBusy) return;
    const cancelling = promptTailPending === true;
    if (!cancelling) {
      const cfg = promptConfigOrEmpty();
      const hasTailContent =
        getEffectiveCompiled(cfg).tail.trim().length > 0 ||
        cfg.tail.includeFullPreset === true;
      if (!hasTailContent) {
        promptNotice = { tone: 'error', text: CONSOLE_PROMPTS_TRIGGER_EMPTY_TEXT };
        if (opened && activeTab === 'prompts') render();
        return;
      }
    }
    const generation = promptGeneration;
    promptTailBusy = true;
    promptNotice = null;
    if (opened && activeTab === 'prompts') render();
    let ok = false;
    let pending = cancelling ? false : true;
    let failure = '';
    // 预约目标必须与当前编辑作用域对齐：具体对话 → 该对话；全局默认 → 当前活跃对话。
    const chatKey =
      promptScope === 'chat' && promptScopeChatKey
        ? promptScopeChatKey
        : resolveKeepAliveChatKey();
    try {
      if (client && typeof client.triggerPromptLayersTail === 'function') {
        const result = await client.triggerPromptLayersTail({
          ...(cancelling ? { cancel: true } : {}),
          ...(chatKey ? { chatKey } : {}),
        });
        ok = result?.ok === true;
        pending =
          typeof result?.pendingManualTrigger === 'boolean'
            ? result.pendingManualTrigger
            : !cancelling;
        failure = String((result as { error?: unknown })?.error ?? '').trim();
      } else {
        // 兼容旧客户端：直接复用既有「立刻保活」触发/取消链路。
        const result = await requestKeepAliveNow({
          chatKey,
          ...(cancelling ? { cancel: true } : {}),
        });
        ok = result.ok === true;
        pending =
          typeof result.pending === 'boolean' ? result.pending : !cancelling;
        failure = String(result.error ?? '').trim();
      }
    } catch (error) {
      failure = readablePromptError(
        error,
        cancelling
          ? CONSOLE_PROMPTS_TRIGGER_CANCEL_FAILED_TEXT
          : CONSOLE_PROMPTS_TRIGGER_FAILED_TEXT,
      );
    }
    if (disposed || generation !== promptGeneration) return;
    promptTailBusy = false;
    if (ok) {
      promptTailPending = pending === true;
      promptNotice = {
        tone: 'ok',
        text: promptTailPending
          ? CONSOLE_PROMPTS_TRIGGER_PENDING_NOTICE
          : CONSOLE_PROMPTS_TRIGGER_CANCELLED_NOTICE,
      };
    } else {
      const fallbackText = cancelling
        ? CONSOLE_PROMPTS_TRIGGER_CANCEL_FAILED_TEXT
        : CONSOLE_PROMPTS_TRIGGER_FAILED_TEXT;
      promptNotice = {
        tone: 'error',
        text: /[一-龥]/.test(failure) ? failure : fallbackText,
      };
    }
    if (opened && activeTab === 'prompts') render();
  };

  /* ---------------- 「↻ 刷新会话生效」 ---------------- */

  const refreshPromptSession = async (): Promise<void> => {
    if (disposed || promptRefreshing) return;
    const generation = promptGeneration;
    promptRefreshing = true;
    if (opened && activeTab === 'prompts') render();
    let ok = false;
    let failure = '';
    try {
      if (client && typeof client.freshAcpSession === 'function') {
        // 换新会话必须打到当前编辑作用域的对话，绝不误刷别的聊天。
        const chatKey =
          promptScope === 'chat' && promptScopeChatKey
            ? promptScopeChatKey
            : resolveKeepAliveChatKey();
        const result = await client.freshAcpSession({
          ...(chatKey ? { chatKey } : {}),
          ...(selectedModel ? { model: selectedModel } : {}),
        });
        ok = result?.ok === true;
        failure = String(result?.message ?? '').trim();
      }
    } catch (error) {
      failure = readablePromptError(error, '');
    }
    if (disposed || generation !== promptGeneration) return;
    promptRefreshing = false;
    if (ok) {
      promptSysDirty = false;
      promptNotice = { tone: 'ok', text: CONSOLE_PROMPTS_SESSION_REFRESHED_TEXT };
    } else {
      promptNotice = {
        tone: 'error',
        text: /[一-龥]/.test(failure)
          ? failure
          : CONSOLE_PROMPTS_SESSION_REFRESH_FAILED_TEXT,
      };
    }
    if (opened && activeTab === 'prompts') render();
  };

  /* ---------------- 会话作用域：切换 / 开启定制 / 恢复跟随全局 ---------------- */

  /** 解除「恢复跟随全局」的原地二次点击确认武装（超时 / 失焦 / 切作用域共用）。 */
  const clearPromptScopeResetArm = (): void => {
    promptScopeResetArmed = false;
    if (promptScopeResetTimer !== null) {
      clearTimeout(promptScopeResetTimer);
      promptScopeResetTimer = null;
    }
  };

  /**
   * 切换当前编辑作用域并重新拉取对应配置。
   *
   * 红线：Raw 未保存草稿必须先过 {@link requestPromptLeave} 三按钮闸门；
   * 放行后立即清空作用域相关的临时态（二次确认 / 弹窗 / 直通确认）再加载。
   */
  const applyPromptScopeSelection = (
    nextScope: PromptLayersScope,
    nextChatKey: string,
  ): void => {
    promptScope = nextScope;
    promptScopeChatKey = nextScope === 'chat' ? nextChatKey : '';
    // 先按「未定制」保守处理：等服务端回执确认后再放开可编辑态，
    // 绝不让人在未确认的作用域里误写另一套规则。
    promptScopeHasOverride = false;
    promptScopeHasActiveSession = false;
    promptScopeHasActiveSessionKnown = false;
    // 旧作用域的脏标记绝不带进新作用域：等服务端回执重新判定。
    promptSysDirty = false;
    promptScopeUserPinned = true;
    clearPromptScopeResetArm();
    promptDialog = null;
    promptPassthroughConfirm = null;
    promptNotice = null;
    promptLoadError = '';
    if (promptRawTakeover) {
      promptRawTakeover = false;
      resetPromptRawDrafts();
    }
    void loadPromptLayers(true);
  };

  /** 顶部「编辑全局默认」：一键切回全局作用域（同样走未保存闸门）。 */
  const switchPromptScopeToGlobal = (): void => {
    if (disposed) return;
    if (promptScope === 'global' && !promptScopeChatKey) return;
    if (!requestPromptLeave(() => applyPromptScopeSelection('global', ''))) return;
    applyPromptScopeSelection('global', '');
  };

  /** 下拉框切换：统一走未保存闸门，取消时下拉框必须还原回切换前的会话。 */
  const onPromptScopeSelectChange = (node: HTMLSelectElement): void => {
    if (disposed) return;
    const raw = String(node?.value ?? '');
    const nextScope: PromptLayersScope = raw.startsWith('chat:') ? 'chat' : 'global';
    const nextChatKey = nextScope === 'chat' ? raw.slice('chat:'.length).trim() : '';
    if (nextScope === promptScope && nextChatKey === promptScopeChatKey) return;
    const previousValue = promptScopeSelectValue();
    if (!requestPromptLeave(() => applyPromptScopeSelection(nextScope, nextChatKey))) {
      // 取消：把下拉框（以及本轮重绘前的节点）还原回切换前的会话，绝不丢草稿。
      try {
        const live = doc.getElementById(
          CONSOLE_PROMPTS_SCOPE_SELECT_ID,
        ) as HTMLSelectElement | null;
        if (live) live.value = previousValue;
        if (node) node.value = previousValue;
      } catch {
        // 还原失败也不影响既有渲染：下拉框会按旧作用域状态重建。
      }
      if (opened && activeTab === 'prompts') render();
      return;
    }
    applyPromptScopeSelection(nextScope, nextChatKey);
  };

  /**
   * 开启 / 恢复当前对话的专属定制（`POST /ui/acp/prompt-layers/chat-override`）。
   *
   * 红线：失败一律就地提示并保持原状态；成功才采纳服务端回执并切换可编辑态。
   */
  const requestPromptScopeOverride = async (
    action: 'enable' | 'reset',
    copyFrom: 'global' | 'empty' = 'global',
  ): Promise<void> => {
    if (disposed || promptScopeBusy) return;
    const chatKey = promptScope === 'chat' ? promptScopeChatKey : '';
    if (!chatKey) return;
    const label = promptScopeChatLabel(chatKey);
    if (!canWritePromptLayers()) return;
    const generation = promptGeneration;
    promptScopeBusy = true;
    promptNotice = null;
    if (opened && activeTab === 'prompts') render();
    let payload: AcpPromptLayersApiPayload | null = null;
    let failure = '';
    try {
      const updater =
        client && typeof client.updatePromptLayersChatOverride === 'function'
          ? client.updatePromptLayersChatOverride
          : null;
      if (!updater) throw new Error(CONSOLE_PROMPTS_SCOPE_FAILED_TEXT);
      payload = await updater.call(client, {
        action,
        chatKey,
        ...(action === 'enable' ? { copyFrom } : {}),
        ...(label ? { label } : {}),
      });
    } catch (error) {
      failure = readablePromptError(error, CONSOLE_PROMPTS_SCOPE_FAILED_TEXT);
    }
    if (disposed || generation !== promptGeneration) return;
    promptScopeBusy = false;
    if (!payload) {
      const text = /[一-龥]/.test(failure)
        ? failure
        : CONSOLE_PROMPTS_SCOPE_FAILED_TEXT;
      promptNotice = { tone: 'error', text };
      toast(text);
      if (opened && activeTab === 'prompts') render();
      return;
    }
    applyPromptPayload(payload);
    // 请求已成功：作用域与定制态以本次动作的语义为准（服务端即为权威）。
    promptScope = 'chat';
    promptScopeChatKey = chatKey;
    promptScopeMultiChatCapable = true;
    promptScopeHasOverride = action === 'enable';
    // 同步下拉候选的「★ 已定制」标记：服务端回执偶发不带 chatScopes 时也不陈旧。
    const hasKnownOption = promptScopeOptions.some(
      (option) => option.chatKey === chatKey,
    );
    if (hasKnownOption) {
      promptScopeOptions = promptScopeOptions.map((option) =>
        option.chatKey === chatKey
          ? {
              ...option,
              hasOverride: promptScopeHasOverride,
              hasActiveSession: promptScopeHasActiveSession,
            }
          : option,
      );
    } else {
      promptScopeOptions = [
        ...promptScopeOptions,
        {
          chatKey,
          label: promptScopeChatLabel(chatKey),
          hasOverride: promptScopeHasOverride,
          isActive: chatKey === resolveKeepAliveChatKey(),
          hasActiveSession: promptScopeHasActiveSession,
        },
      ];
    }
    promptScopeUserPinned = true;
    clearPromptScopeResetArm();
    promptRawTakeover = false;
    promptNotice = {
      tone: 'ok',
      text:
        action === 'enable'
          ? CONSOLE_PROMPTS_SCOPE_ENABLED_NOTICE
          : CONSOLE_PROMPTS_SCOPE_RESET_NOTICE,
    };
    if (opened && activeTab === 'prompts') render();
  };

  /** 「恢复跟随全局」：第 1 次点击只武装，5 秒内再次点击才真正提交。 */
  const onPromptScopeResetClick = (): void => {
    if (disposed || promptScopeBusy) return;
    if (!promptScopeResetArmed) {
      clearPromptScopeResetArm();
      promptScopeResetArmed = true;
      promptScopeResetTimer = setTimeout(() => {
        promptScopeResetTimer = null;
        if (disposed) return;
        promptScopeResetArmed = false;
        if (opened && activeTab === 'prompts') render();
      }, CONSOLE_PROMPTS_DISCARD_WINDOW_MS);
      render();
      return;
    }
    clearPromptScopeResetArm();
    void requestPromptScopeOverride('reset');
  };

  /* ---------------- Raw：自由编辑 / 实时检测 / 保存 ---------------- */

  /** 进入自由编辑：以「实际生效文本」为基线，绝不从结构化条目重新猜。 */
  const enterPromptRawEdit = (): void => {
    // 跟随全局默认时为只读预览：绝不允许在这里改到全局规则。
    if (isPromptEditingLocked()) return;
    resetPromptRawDrafts();
    promptRawTakeover = true;
    promptRawNotice = null;
    promptView = 'raw';
  };

  const setPromptRawNotice = (tone: 'ok' | 'error', text: string): void => {
    promptRawNotice = { tone, text };
    syncPromptRawLiveNodes();
  };

  /** Fix 09: 计算 AGENTS.md 实际生效字节数（含工具目录或 Native Skill 固定授权说明），与后端 validator 逐字节一致。 */
  const computeEffectiveAgentsBytes = (
    baseAgentsText: string,
    cfg: AcpPromptLayersConfig = promptConfigOrEmpty(),
  ): number =>
    utf8ByteLength(
      compileAgentsWithToolCatalog(
        baseAgentsText,
        cfg.toolPrompts,
        promptLibraryScopeDir || undefined,
        cfg.toolPromptMode,
        cfg.toolPromptReadPolicy,
      ),
    );

  /**
   * 就地刷新 Raw 视图的实时反馈（字节数 / 未识别徽章 / 状态标签 / 保存按钮）。
   *
   * 红线：只写 textContent 与 class / 属性，绝不重建 textarea，绝不打断输入。
   */
  const syncPromptRawLiveNodes = (): void => {
    const cfg = promptConfigOrEmpty();
    for (const section of PROMPT_SECTIONS) {
      const value = promptRawDraft[section];
      const bytes =
        section === 'agents'
          ? computeEffectiveAgentsBytes(value, cfg)
          : utf8ByteLength(value);
      const label = promptRawByteNodes[section];
      if (label) {
        label.textContent =
          section === 'agents'
            ? formatPromptAgentsBytes(bytes)
            : formatPromptBytes(bytes);
        label.classList.toggle(
          'is-over',
          section === 'agents' && bytes > AGENTS_MD_MAX_BYTES,
        );
      }
      const badge = promptRawUnrecNodes[section];
      if (badge) {
        const info = detectRawUnrecognized(section, value, cfg);
        badge.textContent = CONSOLE_PROMPTS_RAW_UNRECOGNIZED_TEXT;
        badge.classList.toggle('agy-hidden', info.hasUnrecognized !== true);
        badge.dataset.strayCount = String(info.strayCount);
      }
    }
    if (promptRawStatusNode) {
      const dirty = isPromptRawDirty();
      promptRawStatusNode.textContent = !promptRawTakeover
        ? CONSOLE_PROMPTS_RAW_STATUS_READONLY_TEXT
        : dirty
          ? CONSOLE_PROMPTS_RAW_STATUS_DIRTY_TEXT
          : CONSOLE_PROMPTS_RAW_STATUS_FREE_TEXT;
      promptRawStatusNode.classList.toggle('is-dirty', dirty);
      promptRawStatusNode.classList.toggle(
        'is-free',
        promptRawTakeover && !dirty,
      );
    }
    if (promptRawSaveNode) {
      promptRawSaveNode.hidden = !promptRawTakeover;
      promptRawSaveNode.disabled = promptSaving;
      promptRawSaveNode.textContent = promptSaving
        ? CONSOLE_PROMPTS_RAW_SAVE_BUSY_TEXT
        : CONSOLE_PROMPTS_RAW_SAVE_TEXT;
    }
    if (promptRawNoticeNode) {
      promptRawNoticeNode.textContent = promptRawNotice ? promptRawNotice.text : '';
      promptRawNoticeNode.classList.toggle('agy-hidden', !promptRawNotice);
      promptRawNoticeNode.classList.toggle(
        'is-error',
        promptRawNotice?.tone === 'error',
      );
    }
  };

  const onPromptRawInput = (
    section: PromptLayerSection,
    value: unknown,
  ): void => {
    if (!promptRawTakeover) return;
    promptRawDraft[section] = String(value ?? '');
    syncPromptRawLiveNodes();
  };

  /**
   * 把三区 Raw 草稿回写为结构化配置并同步保存（含 24,000 B 硬校验）。
   *
   * @returns true 表示已成功保存到服务端。
   */
  const commitPromptRawDraft = async (): Promise<boolean> => {
    if (disposed || isPromptEditingLocked()) return false;
    const currentCfg = promptConfigOrEmpty();
    const agentsBytes = computeEffectiveAgentsBytes(promptRawDraft.agents, currentCfg);
    if (agentsBytes > AGENTS_MD_MAX_BYTES) {
      setPromptRawNotice('error', CONSOLE_PROMPTS_TOO_LARGE_TEXT);
      return false;
    }
    const rawInputs = {
      agents: promptRawDraft.agents,
      systemPrompt: promptRawDraft.systemPrompt,
      tail: promptRawDraft.tail,
    };
    const beforeSystemPrompt = getEffectiveCompiled(currentCfg).systemPrompt;
    const next = applyRawEdits(currentCfg, rawInputs);
    const validation = validatePromptLayersConfig(
      next,
      promptLibraryScopeDir ? { scopeDir: promptLibraryScopeDir } : undefined,
    );
    if (!validation.ok) {
      setPromptRawNotice(
        'error',
        validation.code === 'AGENTS_MD_TOO_LARGE'
          ? CONSOLE_PROMPTS_TOO_LARGE_TEXT
          : validation.message,
      );
      return false;
    }
    // 仅当 systemPrompt 实际生效文本变化、且确有活跃 ACP 会话时才标记脏
    //（最终一律由服务端回执精确对齐，绝不盲目点亮换新提示）。
    if (
      getEffectiveCompiled(next).systemPrompt !== beforeSystemPrompt &&
      canPromptPromptSessionRefresh()
    ) {
      promptSysDirty = true;
    }
    return persistPromptConfig(next, CONSOLE_PROMPTS_RAW_SAVED_TEXT);
  };

  const savePromptRaw = async (): Promise<void> => {
    if (disposed || promptSaving || isPromptEditingLocked()) return;
    const saved = await commitPromptRawDraft();
    if (disposed || !saved) return;
    promptRawTakeover = true;
    promptRawNotice = { tone: 'ok', text: CONSOLE_PROMPTS_RAW_SAVED_TEXT };
    syncPromptRawLiveNodes();
  };

  /* ---------------- Raw 未保存离开拦截 ---------------- */

  const resolvePromptUnsaved = (choice: 'cancel' | 'discard' | 'save'): void => {
    if (disposed) return;
    if (choice === 'cancel') {
      promptUnsavedOpen = false;
      promptUnsavedError = '';
      promptPendingLeave = null;
      render();
      return;
    }
    if (choice === 'discard') {
      promptRawTakeover = false;
      resetPromptRawDrafts();
      promptUnsavedOpen = false;
      promptUnsavedError = '';
      const action = promptPendingLeave;
      promptPendingLeave = null;
      render();
      if (action) action();
      return;
    }
    void (async () => {
      const generation = promptGeneration;
      const saved = await commitPromptRawDraft();
      if (disposed || generation !== promptGeneration) return;
      if (!saved) {
        promptUnsavedError =
          promptRawNotice?.text ?? CONSOLE_PROMPTS_TOO_LARGE_TEXT;
        render();
        return;
      }
      promptRawTakeover = false;
      resetPromptRawDrafts();
      promptUnsavedOpen = false;
      promptUnsavedError = '';
      const action = promptPendingLeave;
      promptPendingLeave = null;
      render();
      if (action) action();
    })();
  };

  /**
   * 离开「提示词编排」前统一闸门。
   *
   * - 不在 Raw 自由编辑：直接放行；
   * - 自由编辑但没有任何改动：静默退出自由编辑并放行（绝不弹窗）；
   * - 自由编辑且有未保存改动：弹出控制台风格三按钮确认框并返回 false，交由
   *   人类裁决，由确认框在结束后继续原本的切换 / 离开动作。
   */
  const requestPromptLeave = (proceed: () => void): boolean => {
    if (activeTab !== 'prompts') return true;
    if (promptView !== 'raw' || !promptRawTakeover) {
      closePromptInfo();
      return true;
    }
    if (!isPromptRawDirty()) {
      promptRawTakeover = false;
      resetPromptRawDrafts();
      closePromptInfo();
      return true;
    }
    promptDialog = null;
    promptUnsavedOpen = true;
    promptUnsavedError = '';
    promptPendingLeave = proceed;
    closePromptInfo();
    render();
    return false;
  };

  const togglePromptRawTakeover = (): void => {
    if (disposed) return;
    if (isPromptEditingLocked()) return;
    if (!promptRawTakeover) {
      enterPromptRawEdit();
      render();
      return;
    }
    if (isPromptRawDirty()) {
      promptPendingLeave = () => {
        promptRawTakeover = false;
        resetPromptRawDrafts();
        render();
      };
      promptUnsavedOpen = true;
      promptUnsavedError = '';
      render();
      return;
    }
    promptRawTakeover = false;
    resetPromptRawDrafts();
    render();
  };

  const setPromptView = (view: ConsolePromptsView): void => {
    if (disposed || view === promptView) return;
    closePromptInfo();
    if (view === 'blocks') {
      if (
        !requestPromptLeave(() => {
          promptRawTakeover = false;
          resetPromptRawDrafts();
          promptView = 'blocks';
          render();
        })
      ) {
        return;
      }
      promptRawTakeover = false;
      resetPromptRawDrafts();
      promptView = 'blocks';
      render();
      return;
    }
    // 点顶部 Raw：统一展示实际生效文本，默认只读。
    promptView = 'raw';
    if (!promptRawTakeover) resetPromptRawDrafts();
    render();
  };

  /** 「去 Raw 检查」：直达 Raw 并自动解锁自由编辑，滚动聚焦对应分区。 */
  const jumpToPromptRawCheck = (section: PromptLayerSection): void => {
    if (disposed || isPromptEditingLocked()) return;
    closePromptInfo();
    enterPromptRawEdit();
    render();
    try {
      const host = doc.getElementById('agy-console-prompt-raw-' + section);
      (host as unknown as { scrollIntoView?: (options?: unknown) => void })
        ?.scrollIntoView?.({ block: 'center' });
      const area = host?.querySelector?.(
        '.agy-console-prompt-raw-textarea',
      ) as unknown as { focus?: () => void } | null;
      area?.focus?.();
    } catch {
      // 滚动 / 聚焦失败绝不影响主链路。
    }
  };

  /* ---------------- 第 5 页签：无边框 ⓘ 气泡 ---------------- */

  const clearPromptInfoTimers = (): void => {
    if (promptInfoOpenTimer !== null) {
      clearTimeout(promptInfoOpenTimer);
      promptInfoOpenTimer = null;
    }
    if (promptInfoCloseTimer !== null) {
      clearTimeout(promptInfoCloseTimer);
      promptInfoCloseTimer = null;
    }
  };

  const syncPromptInfoButtons = (): void => {
    for (const section of PROMPT_INFO_KEYS) {
      const node = promptInfoAnchorNodes[section];
      if (!node) continue;
      node.classList.toggle(
        'is-pinned',
        promptInfoPinned && promptInfoKey === section,
      );
      node.classList.toggle(
        'is-open',
        !promptInfoPinned && promptInfoKey === section,
      );
    }
  };

  /** 就地按锚点矩形定位气泡（无矩形环境自动退回 CSS 定位）。 */
  const positionPromptInfo = (anchor: HTMLElement | null): void => {
    try {
      const rect = (
        anchor as unknown as {
          getBoundingClientRect?: () => {
            top: number;
            left: number;
            width: number;
            height: number;
            bottom: number;
          };
        }
      )?.getBoundingClientRect?.();
      if (!rect || !Number.isFinite(rect.bottom)) return;
      const view = readViewport();
      const width = 264;
      const height = 92;
      let top = rect.bottom + 8;
      if (top + height > view.height - 12) {
        top = Math.max(12, rect.top - height - 8);
      }
      let left = rect.left + rect.width / 2 - width / 2;
      left = Math.max(12, Math.min(view.width - width - 12, left));
      promptInfoPopover.style.top = top + 'px';
      promptInfoPopover.style.left = left + 'px';
    } catch {
      // 无矩形环境（单测 / 极老宿主）保持 CSS 默认定位。
    }
  };

  const openPromptInfo = (
    section: PromptInfoKey,
    anchor: HTMLElement | null,
    pinned: boolean,
  ): void => {
    const lines = CONSOLE_PROMPTS_INFO_DOCS[section];
    if (!lines || lines.length === 0) return;
    promptInfoKey = section;
    promptInfoPinned = pinned === true;
    promptInfoPopover.classList.toggle('is-wide', section === 'toolPrompts');
    promptInfoBody.replaceChildren(
      ...lines.map((line) => {
        let extraClass = '';
        if (/^[1-3]\.\s/.test(line)) {
          extraClass = ' is-bullet';
        } else if (line.endsWith('：')) {
          extraClass = ' is-heading';
        } else if (line.startsWith('注意：')) {
          extraClass = ' is-note';
        }
        return createNode(
          doc,
          'div',
          'agy-console-prompt-popover-line' + extraClass,
          line,
        );
      }),
    );
    promptInfoPopover.classList.remove('agy-hidden');
    positionPromptInfo(anchor);
    syncPromptInfoButtons();
  };

  const closePromptInfo = (): void => {
    clearPromptInfoTimers();
    promptInfoKey = null;
    promptInfoPinned = false;
    promptInfoPopover.classList.add('agy-hidden');
    syncPromptInfoButtons();
  };

  const onPromptInfoEnter = (
    section: PromptInfoKey,
    anchor: HTMLElement | null,
  ): void => {
    clearPromptInfoTimers();
    // 已固定同一枚：保持不动；已固定其它说明：绝不抢焦。
    if (promptInfoPinned) return;
    promptInfoOpenTimer = setTimeout(() => {
      promptInfoOpenTimer = null;
      if (disposed || promptInfoPinned) return;
      openPromptInfo(section, anchor, false);
    }, CONSOLE_PROMPTS_INFO_HOVER_OPEN_MS);
  };

  const onPromptInfoLeave = (): void => {
    if (promptInfoOpenTimer !== null) {
      clearTimeout(promptInfoOpenTimer);
      promptInfoOpenTimer = null;
    }
    if (promptInfoPinned) return;
    promptInfoCloseTimer = setTimeout(() => {
      promptInfoCloseTimer = null;
      if (disposed || promptInfoPinned) return;
      closePromptInfo();
    }, CONSOLE_PROMPTS_INFO_HOVER_CLOSE_MS);
  };

  const onPromptInfoClick = (
    section: PromptInfoKey,
    anchor: HTMLElement | null,
  ): void => {
    clearPromptInfoTimers();
    if (promptInfoPinned && promptInfoKey === section) {
      closePromptInfo();
      return;
    }
    openPromptInfo(section, anchor, true);
  };

  // 气泡自身同样参与悬停：移入不关、移出 180ms 收起（固定态忽略）。
  attach(promptInfoPopover as unknown as EventTargetLike, 'mouseenter', () => {
    if (promptInfoCloseTimer !== null) {
      clearTimeout(promptInfoCloseTimer);
      promptInfoCloseTimer = null;
    }
  });
  attach(promptInfoPopover as unknown as EventTargetLike, 'mouseleave', () => {
    if (promptInfoPinned) return;
    promptInfoCloseTimer = setTimeout(() => {
      promptInfoCloseTimer = null;
      if (disposed || promptInfoPinned) return;
      closePromptInfo();
    }, CONSOLE_PROMPTS_INFO_HOVER_CLOSE_MS);
  });

  /**
   * 空白处点击关闭气泡（固定态同样关闭，与原型一致）。
   *
   * 兼容性红线：真实 DOM 里点击矢量图标时 `event.target` 是 SVG 子节点，
   * 因此一律沿父链向上找「ⓘ 按钮」，绝不用 className 字符串匹配。
   */
  const onPromptDocumentClick = (event: any): void => {
    if (disposed) return;
    if (!promptInfoKey) return;
    const target = event?.target ?? null;
    try {
      if (target && promptInfoPopover.contains?.(target)) return;
    } catch {
      // contains 不可用：按外部点击处理。
    }
    let node: any = target;
    let guard = 0;
    while (node && guard < 12) {
      if (
        node.getAttribute?.('data-agy-action') === CONSOLE_PROMPTS_ACTIONS.info ||
        node.getAttribute?.('data-agy-action') === CONSOLE_PROMPTS_ACTIONS.toolInfo
      ) {
        return;
      }
      node = node.parentElement ?? null;
      guard += 1;
    }
    closePromptInfo();
  };
  attach(doc as unknown as EventTargetLike, 'click', onPromptDocumentClick);

  const promptInfoLabel = (section: PromptInfoKey): string =>
    section === 'toolPrompts' ? '按需工具提示词（read_file）' : promptSectionName(section);

  const renderPromptInfoButton = (section: PromptInfoKey): HTMLElement => {
    const button = createButton(doc, 'agy-console-info-btn', '');
    button.setAttribute(
      'data-agy-action',
      section === 'toolPrompts'
        ? CONSOLE_PROMPTS_ACTIONS.toolInfo
        : CONSOLE_PROMPTS_ACTIONS.info,
    );
    button.setAttribute('data-info-key', section);
    button.setAttribute(
      'aria-label',
      promptInfoLabel(section) + ' 说明',
    );
    setMarkup(button, CONSOLE_PROMPTS_INFO_ICON_SVG);
    button.classList.toggle(
      'is-pinned',
      promptInfoPinned && promptInfoKey === section,
    );
    button.classList.toggle(
      'is-open',
      !promptInfoPinned && promptInfoKey === section,
    );
    button.addEventListener('mouseenter', (event: any) => {
      onPromptInfoEnter(section, (event?.currentTarget ?? button) as HTMLElement);
    });
    button.addEventListener('mouseleave', () => onPromptInfoLeave());
    button.addEventListener('click', (event: any) => {
      event?.stopPropagation?.();
      onPromptInfoClick(section, (event?.currentTarget ?? button) as HTMLElement);
    });
    promptInfoAnchorNodes[section] = button;
    return button;
  };

  /* ---------------- 第 5 页签：添加 / 编辑弹窗 + 未保存确认框 ---------------- */

  /** 当前弹窗草稿对 AGENTS.md 实际体积的贡献（含本次未保存输入）。 */
  const promptDialogAgentsBytes = (dialog: {
    mode: 'add' | 'edit';
    section: PromptLayerSection;
    itemId: string;
    name: string;
    content: string;
  }): number => {
    const cfg = promptConfigOrEmpty();
    const items: PromptLayerItem[] = cfg.agents.map((item) => ({ ...item }));
    if (dialog.mode === 'add') {
      items.push({
        id: '__prompt_dialog_draft__',
        name: dialog.name.trim() || CONSOLE_PROMPTS_UNTITLED_TEXT,
        content: dialog.content,
        enabled: true,
      });
    } else {
      const target = items.find((item) => item.id === dialog.itemId);
      if (target) {
        target.name = dialog.name;
        target.content = dialog.content;
      }
    }
    return computeEffectiveAgentsBytes(compileHeadItems(items), cfg);
  };

  const formatPromptDialogCount = (dialog: {
    mode: 'add' | 'edit';
    section: PromptLayerSection;
    itemId: string;
    name: string;
    content: string;
  }): string =>
    dialog.section === 'agents'
      ? formatPromptAgentsBytes(promptDialogAgentsBytes(dialog))
      : formatPromptBytes(utf8ByteLength(dialog.content));

  const syncPromptDialogCount = (): void => {
    if (!promptDialog) return;
    if (promptDialogCountNode) {
      promptDialogCountNode.textContent = formatPromptDialogCount(promptDialog);
      promptDialogCountNode.classList.toggle(
        'is-over',
        promptDialog.section === 'agents' &&
          promptDialogAgentsBytes(promptDialog) > AGENTS_MD_MAX_BYTES,
      );
    }
    if (promptDialogErrorNode && promptDialog.error) {
      promptDialogErrorNode.textContent = promptDialog.error;
    }
  };

  const renderPromptDialogCard = (dialog: {
    mode: 'add' | 'edit';
    section: PromptLayerSection;
    itemId: string;
    name: string;
    content: string;
    error: string;
  }): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-console-prompt-dialog');
    card.setAttribute('role', 'dialog');
    card.dataset.promptDialog = dialog.mode;
    card.dataset.promptSection = dialog.section;
    card.append(
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-title',
        dialog.mode === 'add'
          ? CONSOLE_PROMPTS_DIALOG_ADD_TITLE
          : CONSOLE_PROMPTS_DIALOG_EDIT_TITLE,
      ),
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-section',
        promptSectionName(dialog.section),
      ),
    );

    const nameInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input');
    nameInput.id = CONSOLE_PROMPTS_DIALOG_NAME_ID;
    nameInput.type = 'text';
    nameInput.value = dialog.name;
    nameInput.placeholder = CONSOLE_PROMPTS_NAME_PLACEHOLDER;
    nameInput.setAttribute('aria-label', CONSOLE_PROMPTS_NAME_PLACEHOLDER);
    nameInput.addEventListener('input', () => {
      if (!promptDialog) return;
      promptDialog.name = String(nameInput.value ?? '');
      syncPromptDialogCount();
    });
    card.append(nameInput);

    const contentInput = createNode(
      doc,
      'textarea',
      'agy-console-prompt-dialog-textarea',
    );
    contentInput.id = CONSOLE_PROMPTS_DIALOG_CONTENT_ID;
    contentInput.rows = 5;
    contentInput.value = dialog.content;
    contentInput.placeholder = CONSOLE_PROMPTS_CONTENT_PLACEHOLDER;
    contentInput.setAttribute('aria-label', CONSOLE_PROMPTS_CONTENT_PLACEHOLDER);
    contentInput.addEventListener('input', () => {
      if (!promptDialog) return;
      promptDialog.content = String(contentInput.value ?? '');
      syncPromptDialogCount();
    });
    card.append(contentInput);

    const count = createNode(
      doc,
      'div',
      'agy-console-prompt-dialog-count' +
        (dialog.section === 'agents' &&
        promptDialogAgentsBytes(dialog) > AGENTS_MD_MAX_BYTES
          ? ' is-over'
          : ''),
      formatPromptDialogCount(dialog),
    );
    promptDialogCountNode = count;
    card.append(count);

    const error = createNode(
      doc,
      'div',
      'agy-console-prompt-dialog-error' + (dialog.error ? '' : ' agy-hidden'),
      dialog.error,
    );
    promptDialogErrorNode = error;
    card.append(error);

    const actions = createNode(doc, 'div', 'agy-console-prompt-dialog-actions');
    const cancel = createButton(
      doc,
      'agy-console-btn',
      CONSOLE_PROMPTS_DIALOG_CANCEL_TEXT,
    );
    cancel.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.dialogCancel);
    cancel.addEventListener('click', () => {
      if (disposed) return;
      promptDialog = null;
      promptDialogCountNode = null;
      promptDialogErrorNode = null;
      render();
    });
    const save = createButton(
      doc,
      'agy-console-btn is-primary',
      CONSOLE_PROMPTS_DIALOG_SAVE_TEXT,
    );
    save.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.dialogSave);
    save.disabled = promptSaving;
    save.addEventListener('click', () => {
      if (disposed || promptSaving) return;
      savePromptDialog();
    });
    actions.append(cancel, save);
    card.append(actions);
    return card;
  };

  const renderPromptUnsavedCard = (): HTMLElement => {
    const card = createNode(
      doc,
      'div',
      'agy-console-prompt-dialog agy-console-prompt-unsaved',
    );
    card.setAttribute('role', 'dialog');
    card.append(
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-title',
        CONSOLE_PROMPTS_UNSAVED_TITLE,
      ),
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-text',
        CONSOLE_PROMPTS_UNSAVED_TEXT,
      ),
    );
    if (promptUnsavedError) {
      card.append(
        createNode(
          doc,
          'div',
          'agy-console-prompt-dialog-error',
          promptUnsavedError,
        ),
      );
    }
    const actions = createNode(doc, 'div', 'agy-console-prompt-dialog-actions');
    const cancel = createButton(
      doc,
      'agy-console-btn',
      CONSOLE_PROMPTS_UNSAVED_CANCEL_TEXT,
    );
    cancel.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.unsavedCancel);
    cancel.addEventListener('click', () => {
      if (disposed) return;
      resolvePromptUnsaved('cancel');
    });
    const discard = createButton(
      doc,
      'agy-console-btn agy-console-prompt-danger',
      CONSOLE_PROMPTS_UNSAVED_DISCARD_TEXT,
    );
    discard.setAttribute(
      'data-agy-action',
      CONSOLE_PROMPTS_ACTIONS.unsavedDiscard,
    );
    discard.addEventListener('click', () => {
      if (disposed) return;
      resolvePromptUnsaved('discard');
    });
    const save = createButton(
      doc,
      'agy-console-btn is-primary',
      CONSOLE_PROMPTS_UNSAVED_SAVE_TEXT,
    );
    save.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.unsavedSave);
    save.disabled = promptSaving;
    save.addEventListener('click', () => {
      if (disposed || promptSaving) return;
      resolvePromptUnsaved('save');
    });
    actions.append(cancel, discard, save);
    card.append(actions);
    return card;
  };

  const renderPromptPassthroughConfirmCard = (confirm: {
    section: PromptLayerSection;
    apply: () => void;
  }): HTMLElement => {
    const card = createNode(
      doc,
      'div',
      'agy-console-prompt-dialog agy-console-prompt-passthrough-confirm',
    );
    card.setAttribute('role', 'dialog');
    card.dataset.promptSection = confirm.section;
    card.append(
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-title',
        CONSOLE_PROMPTS_PASSTHROUGH_CONFIRM_TITLE,
      ),
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-text',
        '「' +
          promptSectionName(confirm.section) +
          '」当前包含未识别的游离内容，继续此操作会将其清理并按编辑器条目重新保存。',
      ),
    );
    const actions = createNode(doc, 'div', 'agy-console-prompt-dialog-actions');
    const cancel = createButton(
      doc,
      'agy-console-btn',
      CONSOLE_PROMPTS_PASSTHROUGH_CONFIRM_CANCEL_TEXT,
    );
    cancel.setAttribute(
      'data-agy-action',
      CONSOLE_PROMPTS_ACTIONS.passthroughCancel,
    );
    cancel.addEventListener('click', () => {
      if (disposed) return;
      promptPassthroughConfirm = null;
      render();
    });
    const jump = createButton(
      doc,
      'agy-console-btn',
      CONSOLE_PROMPTS_PASSTHROUGH_CONFIRM_JUMP_TEXT,
    );
    jump.setAttribute(
      'data-agy-action',
      CONSOLE_PROMPTS_ACTIONS.passthroughJump,
    );
    jump.addEventListener('click', () => {
      if (disposed) return;
      const targetSection = confirm.section;
      promptPassthroughConfirm = null;
      promptDialog = null;
      jumpToPromptRawCheck(targetSection);
    });
    const ok = createButton(
      doc,
      'agy-console-btn agy-console-prompt-danger',
      CONSOLE_PROMPTS_PASSTHROUGH_CONFIRM_OK_TEXT,
    );
    ok.setAttribute(
      'data-agy-action',
      CONSOLE_PROMPTS_ACTIONS.passthroughConfirm,
    );
    ok.disabled = promptSaving;
    ok.addEventListener('click', () => {
      if (disposed || promptSaving) return;
      const run = confirm.apply;
      promptPassthroughConfirm = null;
      run();
    });
    actions.append(cancel, jump, ok);
    card.append(actions);
    return card;
  };

  const clearPromptToolDeleteArm = (): void => {
    promptToolDeleteArmedId = '';
    if (promptToolDeleteTimer !== null) {
      clearTimeout(promptToolDeleteTimer);
      promptToolDeleteTimer = null;
    }
  };

  const promptToolItems = (): ToolPromptItem[] =>
    normalizeToolPromptItems(promptConfigOrEmpty().toolPrompts);

  const promptToolMode = (): ToolPromptExposureMode =>
    resolveToolPromptMode(promptConfigOrEmpty().toolPromptMode);

  const promptToolReadPolicy = (): ToolPromptReadPolicy =>
    resolveToolPromptReadPolicy(promptConfigOrEmpty().toolPromptReadPolicy);

  const updatePromptToolReadPolicy = (nextPolicy: ToolPromptReadPolicy): void => {
    if (disposed || isPromptFollowingGlobal() || promptSaving) return;
    const prevPolicy = promptToolReadPolicy();
    if (prevPolicy === nextPolicy) return;
    const next = clonePromptConfig(promptConfigOrEmpty());
    if (nextPolicy === 'always') {
      delete next.toolPromptReadPolicy;
    } else {
      next.toolPromptReadPolicy = nextPolicy;
    }
    const check = validatePromptLayersConfig(
      next,
      promptLibraryScopeDir ? { scopeDir: promptLibraryScopeDir } : undefined,
    );
    if (!check.ok) {
      toast(check.message);
      promptNotice = { tone: 'error', text: check.message };
      render();
      return;
    }
    const successMsg =
      nextPolicy === 'always'
        ? '已切换为强制读取（会话首次必读，已读不重读）'
        : '已切换为按需读取';
    void persistPromptConfig(next, successMsg);
  };

  const updatePromptToolMode = (nextMode: ToolPromptExposureMode): void => {
    if (disposed || isPromptFollowingGlobal() || promptSaving) return;
    const prevMode = promptToolMode();
    if (prevMode === nextMode) return;
    const next = clonePromptConfig(promptConfigOrEmpty());
    if (nextMode === 'standard') {
      delete next.toolPromptMode;
    } else {
      next.toolPromptMode = nextMode;
    }
    const check = validatePromptLayersConfig(
      next,
      promptLibraryScopeDir ? { scopeDir: promptLibraryScopeDir } : undefined,
    );
    if (!check.ok) {
      toast(check.message);
      promptNotice = { tone: 'error', text: check.message };
      render();
      return;
    }
    let successMsg: string;
    if (nextMode === 'native_skill') {
      successMsg = '已切换为原生 Skill 模式，已有进行中会话请点「换新会话」生效';
    } else if (nextMode === 'skill_format') {
      successMsg =
        prevMode === 'native_skill'
          ? '已切换为 SKILL.md 格式封装模式，已有进行中会话请点「换新会话」生效'
          : '已切换为 SKILL.md 格式封装模式';
    } else {
      successMsg =
        prevMode === 'native_skill'
          ? '已切换为标准 .md 模式，已有进行中会话请点「换新会话」生效'
          : '已切换为标准 .md 模式';
    }
    void persistPromptConfig(next, successMsg);
  };

  const togglePromptToolSkillFormat = (): void => {
    const current = promptToolMode();
    // 开关 1：A → B；B/C 关闭时统一回退到 A（原生 Skill 依赖 SKILL.md 格式）。
    updatePromptToolMode(current === 'standard' ? 'skill_format' : 'standard');
  };

  const togglePromptToolNativeSkill = (): void => {
    const current = promptToolMode();
    // 开关 2：A/B 开启 → C；C 关闭 → 回退到 B。
    updatePromptToolMode(current === 'native_skill' ? 'skill_format' : 'native_skill');
  };

  const openPromptToolDialog = (mode: 'add' | 'edit', itemId = ''): void => {
    if (disposed || isPromptFollowingGlobal()) return;
    closePromptInfo();
    const existing =
      mode === 'edit' ? promptToolItems().find((entry) => entry.id === itemId) ?? null : null;
    if (mode === 'edit' && !existing) return;
    promptToolImportDialog = null;
    promptToolDialog = {
      mode,
      itemId: existing ? existing.id : '',
      name: existing ? existing.name : '',
      description: existing ? existing.description : '',
      content: existing ? existing.content : '',
      enabled: existing ? existing.enabled : true,
      error: '',
    };
    render();
  };

  const savePromptToolDialog = (): void => {
    const dialog = promptToolDialog;
    if (!dialog || disposed || promptSaving) return;
    const name = dialog.name.trim();
    const description = dialog.description.trim();
    const content = dialog.content;
    if (!name && !content.trim()) {
      dialog.error = '请填写标题或提示词正文。';
      render();
      return;
    }
    if (!content.trim()) {
      dialog.error = '提示词正文不能为空。';
      render();
      return;
    }
    const next = clonePromptConfig(promptConfigOrEmpty());
    const list = normalizeToolPromptItems(next.toolPrompts);
    if (dialog.mode === 'edit' && dialog.itemId) {
      const idx = list.findIndex((entry) => entry.id === dialog.itemId);
      if (idx >= 0) {
        const prev = list[idx]!;
        list[idx] = {
          ...prev,
          name: name || prev.id,
          description,
          content,
          enabled: dialog.enabled,
        };
      }
    } else {
      const used = new Set(list.map((entry) => entry.id));
      const newId = sanitizeToolPromptId(name || 'custom', list.length, used);
      list.push({
        id: newId,
        name: name || newId,
        description,
        content,
        enabled: dialog.enabled,
        source: { kind: 'custom' },
      });
    }
    next.toolPrompts = list;
    const check = validatePromptLayersConfig(
      next,
      promptLibraryScopeDir ? { scopeDir: promptLibraryScopeDir } : undefined,
    );
    if (!check.ok) {
      dialog.error = check.message;
      render();
      return;
    }
    promptToolDialog = null;
    void persistPromptConfig(next, dialog.mode === 'edit' ? '已更新工具提示词' : '已添加工具提示词');
  };

  const togglePromptToolItem = (itemId: string): void => {
    if (disposed || isPromptFollowingGlobal() || promptSaving) return;
    const next = clonePromptConfig(promptConfigOrEmpty());
    const list = normalizeToolPromptItems(next.toolPrompts);
    const target = list.find((entry) => entry.id === itemId);
    if (!target) return;
    target.enabled = !target.enabled;
    next.toolPrompts = list;
    const check = validatePromptLayersConfig(
      next,
      promptLibraryScopeDir ? { scopeDir: promptLibraryScopeDir } : undefined,
    );
    if (!check.ok) {
      toast(check.message);
      promptNotice = { tone: 'error', text: check.message };
      render();
      return;
    }
    void persistPromptConfig(next, target.enabled ? '已启用工具提示词' : '已关闭工具提示词');
  };

  const removePromptToolItem = (itemId: string): void => {
    if (disposed || isPromptFollowingGlobal() || promptSaving) return;
    if (promptToolDeleteArmedId !== itemId) {
      clearPromptToolDeleteArm();
      promptToolDeleteArmedId = itemId;
      promptToolDeleteTimer = setTimeout(() => {
        if (disposed) return;
        promptToolDeleteArmedId = '';
        promptToolDeleteTimer = null;
        if (opened && activeTab === 'prompts') render();
      }, 5000);
      render();
      return;
    }
    clearPromptToolDeleteArm();
    const next = clonePromptConfig(promptConfigOrEmpty());
    next.toolPrompts = normalizeToolPromptItems(next.toolPrompts).filter(
      (entry) => entry.id !== itemId,
    );
    void persistPromptConfig(next, '已删除工具提示词');
  };

  const openPromptToolImport = (
    sourceKind: 'active_preset' | 'preset_json',
    presetName: string,
    entries: PresetCandidateEntry[],
  ): void => {
    if (disposed || isPromptFollowingGlobal()) return;
    closePromptInfo();
    promptToolDialog = null;
    promptToolImportDialog = {
      sourceKind,
      presetName,
      entries,
      selectedIds: new Set<string>(),
      searchQuery: '',
      error: '',
    };
    render();
  };

  const handleReadActivePresetClick = (): void => {
    if (disposed || isPromptFollowingGlobal()) return;
    const ctx = options.getActivePresetContext?.();
    const result = readActivePresetEntries(ctx);
    if (!result.ok) {
      toast(result.error);
      promptNotice = { tone: 'error', text: result.error };
      render();
      return;
    }
    openPromptToolImport('active_preset', result.presetName, result.entries);
  };

  const handleImportPresetJsonText = (jsonText: string, fileName = ''): void => {
    if (disposed || isPromptFollowingGlobal()) return;
    const result = parsePresetJsonEntries(jsonText, fileName);
    if (!result.ok) {
      toast(result.error);
      promptNotice = { tone: 'error', text: result.error };
      render();
      return;
    }
    openPromptToolImport('preset_json', result.presetName, result.entries);
  };

  const confirmPromptToolImport = (): void => {
    const dialog = promptToolImportDialog;
    if (!dialog || disposed || promptSaving) return;
    const picked = dialog.entries.filter((entry) => dialog.selectedIds.has(entry.identifier));
    if (picked.length === 0) {
      dialog.error = '请至少勾选 1 条提示词后再导入。';
      render();
      return;
    }
    const next = clonePromptConfig(promptConfigOrEmpty());
    const list = normalizeToolPromptItems(next.toolPrompts);
    const usedIds = new Set(list.map((entry) => entry.id));
    for (const candidate of picked) {
      const id = sanitizeToolPromptId(candidate.identifier || candidate.name, list.length, usedIds);
      list.push({
        id,
        name: candidate.name,
        description: '',
        content: candidate.content,
        enabled: true,
        source: {
          kind: dialog.sourceKind,
          presetName: dialog.presetName,
          presetIdentifier: candidate.identifier,
        },
      });
    }
    next.toolPrompts = list;
    const check = validatePromptLayersConfig(
      next,
      promptLibraryScopeDir ? { scopeDir: promptLibraryScopeDir } : undefined,
    );
    if (!check.ok) {
      dialog.error = check.message;
      render();
      return;
    }
    promptToolImportDialog = null;
    void persistPromptConfig(
      next,
      '已导入 ' + String(picked.length) + ' 条工具提示词，请在酒馆原预设中自行关闭对应开关',
    );
  };

  const renderPromptToolDialogCard = (
    dialog: NonNullable<typeof promptToolDialog>,
  ): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-console-prompt-dialog agy-console-tool-dialog');
    card.dataset.toolDialog = dialog.mode;
    card.append(
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-title',
        dialog.mode === 'add' ? '添加按需工具提示词' : '编辑按需工具提示词',
      ),
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-section',
        '按需工具提示词（read_file）',
      ),
    );

    const nameInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input');
    nameInput.type = 'text';
    nameInput.value = dialog.name;
    nameInput.placeholder = '条目标题（必填，例如：文风与排版细则）';
    nameInput.setAttribute('aria-label', '条目标题');
    nameInput.dataset.toolField = 'name';
    nameInput.addEventListener('input', () => {
      if (!promptToolDialog) return;
      promptToolDialog.name = String(nameInput.value ?? '');
    });
    card.append(nameInput);

    const descInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input');
    descInput.type = 'text';
    descInput.value = dialog.description;
    descInput.placeholder = '触发说明（可选，告知模型何时读取本条目）';
    descInput.setAttribute('aria-label', '触发说明');
    descInput.dataset.toolField = 'description';
    descInput.addEventListener('input', () => {
      if (!promptToolDialog) return;
      promptToolDialog.description = String(descInput.value ?? '');
    });
    card.append(descInput);

    const contentInput = createNode(doc, 'textarea', 'agy-console-prompt-dialog-textarea');
    contentInput.rows = 7;
    contentInput.value = dialog.content;
    contentInput.placeholder = '提示词正文（支持酒馆宏，保存时保留原始模板）';
    contentInput.setAttribute('aria-label', '提示词正文');
    contentInput.dataset.toolField = 'content';

    const metricsNode = createNode(doc, 'div', 'agy-console-prompt-dialog-count');
    const syncMetrics = (): void => {
      const m = measureToolPromptText(dialog.content);
      const base = formatPromptBytes(m.bytes) + ' · ' + String(m.lines) + ' 行';
      metricsNode.textContent = m.exceedsWarning
        ? base + '（超出 42 KB / 720 行预警，单次 read_file 可能截断，建议拆分）'
        : base;
      metricsNode.classList.toggle('is-over', m.exceedsWarning);
    };
    syncMetrics();
    contentInput.addEventListener('input', () => {
      if (!promptToolDialog) return;
      promptToolDialog.content = String(contentInput.value ?? '');
      syncMetrics();
    });
    card.append(contentInput, metricsNode);

    const enabledLabel = createNode(doc, 'label', 'agy-console-tool-dialog-check');
    const enabledCheck = createNode(doc, 'input', '');
    enabledCheck.type = 'checkbox';
    enabledCheck.checked = dialog.enabled;
    enabledCheck.addEventListener('change', () => {
      if (!promptToolDialog) return;
      promptToolDialog.enabled = Boolean(enabledCheck.checked);
    });
    enabledLabel.append(enabledCheck, createNode(doc, 'span', '', '启用本条目（写入工作区并列入目录）'));
    card.append(enabledLabel);

    const errorNode = createNode(
      doc,
      'div',
      'agy-console-prompt-dialog-error' + (dialog.error ? '' : ' agy-hidden'),
      dialog.error,
    );
    card.append(errorNode);

    const actions = createNode(doc, 'div', 'agy-console-prompt-dialog-actions');
    const cancel = createButton(doc, 'agy-console-btn', CONSOLE_PROMPTS_DIALOG_CANCEL_TEXT);
    cancel.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolDialogCancel);
    cancel.addEventListener('click', () => {
      if (disposed) return;
      promptToolDialog = null;
      render();
    });
    const save = createButton(doc, 'agy-console-btn is-primary', CONSOLE_PROMPTS_DIALOG_SAVE_TEXT);
    save.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolDialogSave);
    save.disabled = promptSaving;
    save.addEventListener('click', () => {
      if (disposed || promptSaving) return;
      savePromptToolDialog();
    });
    actions.append(cancel, save);
    card.append(actions);
    return card;
  };

  const renderPromptToolImportCard = (
    dialog: NonNullable<typeof promptToolImportDialog>,
  ): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-console-prompt-dialog agy-console-tool-import-dialog');
    card.dataset.toolImportSource = dialog.sourceKind;
    card.append(
      createNode(doc, 'div', 'agy-console-prompt-dialog-title', '勾选导入预设提示词'),
      createNode(
        doc,
        'div',
        'agy-console-prompt-dialog-section',
        '来源预设：' + dialog.presetName + '（仅只读导入，绝不修改酒馆原预设）',
      ),
    );

    const toolbar = createNode(doc, 'div', 'agy-console-tool-import-toolbar');
    const searchInput = createNode(doc, 'input', 'agy-console-prompt-dialog-input agy-console-tool-import-search');
    searchInput.type = 'text';
    searchInput.value = dialog.searchQuery;
    searchInput.placeholder = '搜索条目标题或正文关键词…';
    searchInput.setAttribute('aria-label', '搜索预设条目');

    const getFilteredEntries = (): PresetCandidateEntry[] => {
      const q = dialog.searchQuery.trim().toLowerCase();
      return q
        ? dialog.entries.filter(
            (entry) =>
              entry.name.toLowerCase().includes(q) ||
              entry.identifier.toLowerCase().includes(q) ||
              entry.content.toLowerCase().includes(q),
          )
        : dialog.entries;
    };

    const list = createNode(doc, 'div', 'agy-console-tool-import-list');
    const errorNode = createNode(
      doc,
      'div',
      'agy-console-prompt-dialog-error' + (dialog.error ? '' : ' agy-hidden'),
      dialog.error,
    );
    const confirm = createButton(
      doc,
      'agy-console-btn is-primary',
      '导入所选（' + String(dialog.selectedIds.size) + '）',
    );
    confirm.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolImportConfirm);
    confirm.disabled = promptSaving || dialog.selectedIds.size === 0;
    confirm.addEventListener('click', () => {
      if (disposed || promptSaving) return;
      confirmPromptToolImport();
    });

    const syncImportConfirmButton = (): void => {
      confirm.textContent = '导入所选（' + String(dialog.selectedIds.size) + '）';
      confirm.disabled = promptSaving || dialog.selectedIds.size === 0;
      if (dialog.selectedIds.size > 0 && dialog.error) {
        dialog.error = '';
        errorNode.textContent = '';
        errorNode.classList.add('agy-hidden');
      }
    };

    const renderImportRows = (): void => {
      list.replaceChildren();
      const filtered = getFilteredEntries();
      if (filtered.length === 0) {
        list.append(createNode(doc, 'div', 'agy-console-prompt-empty', '没有匹配的预设条目'));
        return;
      }
      for (const entry of filtered) {
        const row = createNode(doc, 'label', 'agy-console-tool-import-row');
        row.dataset.presetIdentifier = entry.identifier;
        const cb = createNode(doc, 'input', 'agy-console-tool-import-checkbox');
        cb.type = 'checkbox';
        cb.checked = dialog.selectedIds.has(entry.identifier);
        cb.addEventListener('change', () => {
          if (!promptToolImportDialog) return;
          if (cb.checked) promptToolImportDialog.selectedIds.add(entry.identifier);
          else promptToolImportDialog.selectedIds.delete(entry.identifier);
          syncImportConfirmButton();
        });
        const info = createNode(doc, 'div', 'agy-console-tool-import-info');
        const headRow = createNode(doc, 'div', 'agy-console-tool-import-head');
        headRow.append(
          createNode(doc, 'span', 'agy-console-tool-import-name', entry.name),
          createNode(
            doc,
            'span',
            'agy-console-tool-tag ' + (entry.enabledInPreset ? 'is-on' : 'is-off'),
            entry.enabledInPreset ? '原预设已启用' : '原预设已关闭',
          ),
          createNode(
            doc,
            'span',
            'agy-console-tool-metrics' + (entry.exceedsWarning ? ' is-warn' : ''),
            formatPromptBytes(entry.bytes) + ' · ' + String(entry.lines) + ' 行' +
              (entry.exceedsWarning ? ' ⚠' : ''),
          ),
        );
        info.append(headRow);
        row.append(cb, info);
        list.append(row);
      }
    };

    searchInput.addEventListener('input', () => {
      if (!promptToolImportDialog) return;
      promptToolImportDialog.searchQuery = String(searchInput.value ?? '');
      renderImportRows();
    });

    const selectAllBtn = createButton(doc, 'agy-console-btn', '全选');
    selectAllBtn.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolImportSelectAll);
    selectAllBtn.addEventListener('click', () => {
      if (!promptToolImportDialog) return;
      for (const entry of getFilteredEntries()) {
        promptToolImportDialog.selectedIds.add(entry.identifier);
      }
      renderImportRows();
      syncImportConfirmButton();
    });

    const invertBtn = createButton(doc, 'agy-console-btn', '反选');
    invertBtn.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolImportInvert);
    invertBtn.addEventListener('click', () => {
      if (!promptToolImportDialog) return;
      for (const entry of getFilteredEntries()) {
        if (promptToolImportDialog.selectedIds.has(entry.identifier)) {
          promptToolImportDialog.selectedIds.delete(entry.identifier);
        } else {
          promptToolImportDialog.selectedIds.add(entry.identifier);
        }
      }
      renderImportRows();
      syncImportConfirmButton();
    });

    toolbar.append(searchInput, selectAllBtn, invertBtn);
    renderImportRows();
    card.append(toolbar, list, errorNode);

    const actions = createNode(doc, 'div', 'agy-console-prompt-dialog-actions');
    const cancel = createButton(doc, 'agy-console-btn', CONSOLE_PROMPTS_DIALOG_CANCEL_TEXT);
    cancel.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolImportCancel);
    cancel.addEventListener('click', () => {
      if (disposed) return;
      promptToolImportDialog = null;
      render();
    });
    actions.append(cancel, confirm);
    card.append(actions);
    return card;
  };

  const renderPromptOverlay = (): void => {
    const activeNodeDialog = nodeDialog;
    if (
      activeNodeDialog &&
      renderedNodeDialogRevision === nodeDialogRevision &&
      promptOverlay.dataset.open === 'true'
    ) {
      paintNodeExportPairingButton();
      return;
    }
    promptDialogCountNode = null;
    promptDialogErrorNode = null;
    nodeExportPairingButton = null;
    renderedNodeDialogRevision = -1;
    promptOverlay.replaceChildren();
    const dialog = promptDialog;
    const toolDialog = promptToolDialog;
    const toolImport = promptToolImportDialog;
    const unsaved = promptUnsavedOpen;
    const passthrough = promptPassthroughConfirm;
    const visible =
      Boolean(activeNodeDialog) ||
      Boolean(passthrough) ||
      Boolean(dialog) ||
      Boolean(toolDialog) ||
      Boolean(toolImport) ||
      unsaved;
    promptOverlay.classList.toggle('agy-hidden', !visible);
    promptOverlay.dataset.open = visible ? 'true' : 'false';
    if (!visible) return;
    promptOverlay.append(
      createNode(doc, 'div', 'agy-console-prompt-scrim'),
    );
    if (activeNodeDialog) {
      promptOverlay.append(renderNodeDialogCard(activeNodeDialog));
      renderedNodeDialogRevision = nodeDialogRevision;
    } else if (passthrough) {
      promptOverlay.append(renderPromptPassthroughConfirmCard(passthrough));
    } else if (unsaved) {
      promptOverlay.append(renderPromptUnsavedCard());
    } else if (toolImport) {
      promptOverlay.append(renderPromptToolImportCard(toolImport));
    } else if (toolDialog) {
      promptOverlay.append(renderPromptToolDialogCard(toolDialog));
    } else if (dialog) {
      promptOverlay.append(renderPromptDialogCard(dialog));
    }
  };

  const openPromptDialog = (
    mode: 'add' | 'edit',
    section: PromptLayerSection,
    itemId = '',
  ): void => {
    if (disposed || isPromptEditingLocked()) return;
    closePromptInfo();
    const item =
      mode === 'edit'
        ? promptItems(section).find((entry) => entry.id === itemId) ?? null
        : null;
    if (mode === 'edit' && !item) return;
    promptUnsavedOpen = false;
    promptUnsavedError = '';
    promptDialog = {
      mode,
      section,
      itemId: mode === 'edit' ? itemId : '',
      name: item ? item.name : '',
      content: item ? item.content : '',
      error: '',
    };
    render();
    try {
      const target = doc.getElementById(
        CONSOLE_PROMPTS_DIALOG_NAME_ID,
      ) as unknown as { focus?: () => void } | null;
      target?.focus?.();
    } catch {
      // 聚焦失败绝不影响弹窗渲染。
    }
  };

  const savePromptDialog = (): void => {
    const dialog = promptDialog;
    if (!dialog || disposed) return;
    const name = dialog.name.trim();
    const content = dialog.content.trim();
    if (!name || !content) {
      dialog.error = CONSOLE_PROMPTS_REQUIRED_TEXT;
      if (promptDialogErrorNode) {
        promptDialogErrorNode.textContent = dialog.error;
        promptDialogErrorNode.classList.remove('agy-hidden');
      }
      return;
    }
    const next = clonePromptConfig(promptConfigOrEmpty());
    const list =
      dialog.section === 'agents'
        ? next.agents
        : dialog.section === 'systemPrompt'
          ? next.systemPrompt
          : next.tail.ownItems;
    if (dialog.mode === 'add') {
      promptItemSeq += 1;
      list.push({
        id:
          dialog.section.slice(0, 2) +
          '-' +
          Date.now().toString(36) +
          '-' +
          String(promptItemSeq),
        name,
        content,
        enabled: true,
      });
    } else {
      const item = list.find((entry) => entry.id === dialog.itemId);
      if (!item) {
        promptDialog = null;
        render();
        return;
      }
      item.name = name;
      item.content = content;
    }
    // AGENTS.md 24,000 B 硬校验（含工具目录 / Native Skill 固定授权说明）：超限一律拦阻保存并就地提示。
    if (
      dialog.section === 'agents' &&
      computeEffectiveAgentsBytes(compileHeadItems(next.agents), next) > AGENTS_MD_MAX_BYTES
    ) {
      dialog.error = CONSOLE_PROMPTS_TOO_LARGE_TEXT;
      if (promptDialogErrorNode) {
        promptDialogErrorNode.textContent = dialog.error;
        promptDialogErrorNode.classList.remove('agy-hidden');
      }
      if (promptDialogCountNode) promptDialogCountNode.classList.add('is-over');
      return;
    }
    const commit = (): void => {
      if (dialog.section === 'systemPrompt' && canPromptPromptSessionRefresh()) {
        promptSysDirty = true;
      }
      next.rawPassthrough[dialog.section] = null;
      const text =
        dialog.mode === 'add' ? '已添加：' + name : '已保存：' + name;
      promptDialog = null;
      promptDialogCountNode = null;
      promptDialogErrorNode = null;
      void persistPromptConfig(next, text);
    };
    runWithPromptPassthroughGuard(dialog.section, commit);
  };

  /* ---------------- 第 5 页签：三区编辑器渲染 ---------------- */

  const renderPromptSectionHead = (section: PromptLayerSection): HTMLElement => {
    const head = createNode(doc, 'div', 'agy-console-prompt-head');
    const titleGroup = createNode(doc, 'div', 'agy-console-prompt-head-title');
    titleGroup.append(
      createNode(
        doc,
        'h2',
        'agy-console-prompt-section-title',
        promptSectionName(section),
      ),
      createNode(
        doc,
        'span',
        'agy-console-prompt-badge',
        CONSOLE_PROMPTS_SECTION_BADGES[section],
      ),
      renderPromptInfoButton(section),
    );

    const meta = createNode(doc, 'div', 'agy-console-prompt-head-meta');
    const compiled = getEffectiveCompiled(
      promptConfigOrEmpty(),
      promptLibraryScopeDir ? { scopeDir: promptLibraryScopeDir } : undefined,
    );
    if (section === 'agents') {
      const bytes = utf8ByteLength(compiled.agents);
      const percent = Math.min(
        100,
        Math.round((bytes / AGENTS_MD_MAX_BYTES) * 100),
      );
      const meter = createNode(doc, 'div', 'agy-console-prompt-meter');
      const fill = createNode(doc, 'i', 'agy-console-prompt-meter-fill');
      fill.style.width = percent + '%';
      fill.classList.toggle('is-over', bytes > AGENTS_MD_MAX_BYTES);
      fill.classList.toggle(
        'is-warn',
        bytes > AGENTS_MD_MAX_BYTES * 0.83 && bytes <= AGENTS_MD_MAX_BYTES,
      );
      meter.append(fill);
      meter.dataset.percent = String(percent);
      const label = createNode(
        doc,
        'span',
        'agy-console-prompt-bytes' +
          (bytes > AGENTS_MD_MAX_BYTES ? ' is-over' : ''),
        formatPromptAgentsBytes(bytes),
      );
      label.dataset.agyRole = 'prompt-agents-bytes';
      meta.append(meter, label);
    } else if (section === 'systemPrompt') {
      // 跟随全局默认时三区为只读预览：绝不出现任何作用于该对话的换新入口。
      if (promptSysDirty && !isPromptFollowingGlobal()) {
        meta.append(renderPromptRefreshSessionButton());
      }
      meta.append(
        createNode(
          doc,
          'span',
          'agy-console-prompt-bytes',
          formatPromptBytes(utf8ByteLength(compiled.systemPrompt)),
        ),
      );
    } else {
      meta.append(
        createNode(
          doc,
          'span',
          'agy-console-prompt-bytes',
          formatPromptBytes(utf8ByteLength(compiled.tail)),
        ),
      );
    }

    const add = createButton(
      doc,
      'agy-console-btn is-primary agy-console-prompt-add',
      CONSOLE_PROMPTS_ADD_TEXT,
    );
    add.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.add);
    add.dataset.promptSection = section;
    add.disabled = isPromptFollowingGlobal();
    add.addEventListener('click', () => {
      if (disposed || isPromptFollowingGlobal()) return;
      openPromptDialog('add', section);
    });
    meta.append(add);
    head.append(titleGroup, meta);
    return head;
  };

  const renderPromptRefreshSessionButton = (): HTMLElement => {
    const button = createButton(
      doc,
      'agy-console-prompt-refresh-session',
      promptRefreshing
        ? CONSOLE_PROMPTS_SESSION_REFRESHING_TEXT
        : CONSOLE_PROMPTS_REFRESH_SESSION_TEXT,
    );
    button.setAttribute(
      'data-agy-action',
      CONSOLE_PROMPTS_ACTIONS.refreshSession,
    );
    button.disabled = promptRefreshing;
    button.addEventListener('click', () => {
      if (disposed || promptRefreshing) return;
      void refreshPromptSession();
    });
    return button;
  };

  /** 未识别内容提示条（每区独立，仅在该区存在 Raw 直通块时出现）。 */
  const renderPromptRawBanner = (
    section: PromptLayerSection,
  ): HTMLElement | null => {
    const block = promptConfigOrEmpty().rawPassthrough[section];
    if (!block) return null;
    const banner = createNode(doc, 'div', 'agy-console-prompt-warnbar');
    banner.dataset.promptSection = section;
    banner.append(
      createNode(
        doc,
        'span',
        'agy-console-prompt-warn-text',
        formatPromptRawBannerText(block.strayCount, block.unrecognizedBytes),
      ),
    );
    const actions = createNode(doc, 'div', 'agy-console-prompt-warn-actions');
    const jump = createButton(
      doc,
      'agy-console-prompt-jump',
      CONSOLE_PROMPTS_JUMP_RAW_TEXT,
    );
    jump.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.jumpRaw);
    jump.dataset.promptSection = section;
    jump.disabled = isPromptFollowingGlobal();
    jump.addEventListener('click', () => {
      if (disposed || isPromptFollowingGlobal()) return;
      jumpToPromptRawCheck(section);
    });

    const armed = promptDiscardArmedSection === section;
    const discard = createButton(
      doc,
      'agy-console-prompt-discard' + (armed ? ' is-armed' : ''),
      armed ? CONSOLE_PROMPTS_DISCARD_ARMED_TEXT : CONSOLE_PROMPTS_DISCARD_TEXT,
    );
    discard.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.discard);
    discard.setAttribute('data-armed', armed ? 'true' : 'false');
    discard.dataset.promptSection = section;
    discard.disabled = isPromptFollowingGlobal();
    discard.addEventListener('click', () => {
      if (disposed || isPromptFollowingGlobal()) return;
      onPromptDiscardClick(section);
    });
    discard.addEventListener('blur', () => {
      if (disposed) return;
      if (promptDiscardArmedSection !== section) return;
      clearPromptDiscardArm();
      render();
    });
    actions.append(jump, discard);
    banner.append(actions);
    return banner;
  };

  const renderPromptItemCard = (
    section: PromptLayerSection,
    item: PromptLayerItem,
    index: number,
    total: number,
    allowRef: boolean,
  ): HTMLElement => {
    // 跟随全局默认：正文可看，但启停 / 排序 / 编辑 / 删除一律禁用（只读预览）。
    const readonly = isPromptFollowingGlobal();
    const card = createNode(
      doc,
      'div',
      'agy-console-prompt-item' + (item.enabled ? '' : ' is-disabled'),
    );
    card.dataset.promptSection = section;
    card.dataset.itemId = item.id;

    const toggle = createButton(
      doc,
      'agy-console-prompt-toggle' + (item.enabled ? ' is-on' : ''),
      '',
    );
    toggle.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toggle);
    toggle.setAttribute('aria-pressed', item.enabled ? 'true' : 'false');
    toggle.setAttribute(
      'aria-label',
      (item.enabled ? '停用' : '启用') +
        '：' +
        (item.name.trim() || CONSOLE_PROMPTS_UNTITLED_TEXT),
    );
    toggle.append(createNode(doc, 'span', 'agy-console-prompt-toggle-knob'));
    toggle.disabled = readonly;
    toggle.addEventListener('click', () => {
      if (disposed || readonly) return;
      togglePromptItem(section, item.id);
    });

    const main = createNode(doc, 'div', 'agy-console-prompt-item-main');
    const titleRow = createNode(doc, 'div', 'agy-console-prompt-item-titles');
    titleRow.append(
      createNode(
        doc,
        'span',
        'agy-console-prompt-item-name',
        item.name.trim() || CONSOLE_PROMPTS_UNTITLED_TEXT,
      ),
      createNode(
        doc,
        'span',
        'agy-console-prompt-item-bytes',
        formatPromptBytes(utf8ByteLength(item.content)),
      ),
    );
    const firstLine = (item.content.split(String.fromCharCode(10))[0] ?? '').slice(
      0,
      52,
    );
    const preview =
      firstLine + (item.content.length > firstLine.length ? '…' : '');
    main.append(
      titleRow,
      createNode(
        doc,
        'div',
        'agy-console-prompt-item-preview',
        preview || CONSOLE_PROMPTS_EMPTY_CONTENT_TEXT,
      ),
    );
    main.addEventListener('click', () => {
      if (disposed || readonly) return;
      openPromptDialog('edit', section, item.id);
    });

    const actions = createNode(doc, 'div', 'agy-console-prompt-item-actions');
    if (allowRef) {
      const reffed = promptConfigOrEmpty().tail.refs.some(
        (ref) => ref.source === section && ref.itemId === item.id,
      );
      const refButton = createButton(
        doc,
        'agy-console-prompt-ref' + (reffed ? ' is-on' : ''),
        reffed ? CONSOLE_PROMPTS_REF_ACTIVE_TEXT : CONSOLE_PROMPTS_REF_TEXT,
      );
      refButton.setAttribute(
        'data-agy-action',
        CONSOLE_PROMPTS_ACTIONS.reference,
      );
      refButton.dataset.promptSection = section;
      refButton.dataset.itemId = item.id;
      refButton.setAttribute('aria-pressed', reffed ? 'true' : 'false');
      refButton.disabled = readonly;
      refButton.addEventListener('click', () => {
        if (disposed || readonly) return;
        togglePromptReference(section as TailRefSource, item.id);
      });
      actions.append(refButton);
    }

    const up = createButton(
      doc,
      'agy-console-prompt-mini',
      CONSOLE_PROMPTS_MOVE_UP_TEXT,
    );
    up.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.moveUp);
    up.disabled = readonly || index === 0;
    up.setAttribute('aria-label', '上移');
    up.addEventListener('click', () => {
      if (disposed || readonly || index === 0) return;
      movePromptItem(section, item.id, -1);
    });
    const down = createButton(
      doc,
      'agy-console-prompt-mini',
      CONSOLE_PROMPTS_MOVE_DOWN_TEXT,
    );
    down.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.moveDown);
    down.disabled = readonly || index === total - 1;
    down.setAttribute('aria-label', '下移');
    down.addEventListener('click', () => {
      if (disposed || readonly || index === total - 1) return;
      movePromptItem(section, item.id, 1);
    });
    const edit = createButton(
      doc,
      'agy-console-prompt-mini',
      CONSOLE_PROMPTS_EDIT_TEXT,
    );
    edit.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.edit);
    edit.disabled = readonly;
    edit.addEventListener('click', () => {
      if (disposed || readonly) return;
      openPromptDialog('edit', section, item.id);
    });
    const remove = createButton(
      doc,
      'agy-console-prompt-mini agy-console-prompt-danger',
      CONSOLE_PROMPTS_DELETE_TEXT,
    );
    remove.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.remove);
    remove.disabled = readonly;
    remove.addEventListener('click', () => {
      if (disposed || readonly) return;
      deletePromptItem(section, item.id);
    });
    actions.append(up, down, edit, remove);
    card.append(toggle, main, actions);
    return card;
  };

  const renderPromptItemList = (
    section: PromptLayerSection,
    items: readonly PromptLayerItem[],
    allowRef: boolean,
  ): HTMLElement => {
    const list = createNode(doc, 'div', 'agy-console-prompt-list');
    if (items.length === 0) {
      list.append(
        createNode(
          doc,
          'div',
          'agy-console-prompt-empty',
          CONSOLE_PROMPTS_EMPTY_ITEMS_TEXT,
        ),
      );
      return list;
    }
    items.forEach((item, index) => {
      list.append(
        renderPromptItemCard(section, item, index, items.length, allowRef),
      );
    });
    return list;
  };

  /** 尾部引用卡：来源徽标 + 标题 + 锚点 / 全文预览 + 一键切换 + 移除。 */
  const renderPromptRefCard = (ref: TailPromptRef): HTMLElement | null => {
    const cfg = promptConfigOrEmpty();
    const sourceItems = ref.source === 'agents' ? cfg.agents : cfg.systemPrompt;
    const item = sourceItems.find((entry) => entry.id === ref.itemId) ?? null;
    if (!item) return null;
    const card = createNode(
      doc,
      'div',
      'agy-console-prompt-ref-card' + (item.enabled ? '' : ' is-disabled'),
    );
    card.dataset.refSource = ref.source;
    card.dataset.refItemId = ref.itemId;
    card.append(
      createNode(
        doc,
        'span',
        'agy-console-prompt-ref-tag',
        ref.source === 'agents' ? 'AGENTS' : 'System',
      ),
      createNode(
        doc,
        'span',
        'agy-console-prompt-ref-name',
        item.name.trim() || CONSOLE_PROMPTS_UNTITLED_TEXT,
      ),
    );
    if (!item.enabled) {
      card.append(
        createNode(doc, 'span', 'agy-console-prompt-ref-off', '已停用'),
      );
    } else {
      const snippet =
        ref.style === 'full'
          ? '<prompt name="' +
            (item.name.trim() || CONSOLE_PROMPTS_UNTITLED_TEXT) +
            '">'
          : formatTailAnchorLine(ref.source, item.name);
      card.append(
        createNode(
          doc,
          'span',
          'agy-console-prompt-ref-snippet',
          snippet.replace(/\r?\n/g, ' '),
        ),
      );
    }
    const readonly = isPromptFollowingGlobal();
    const style = createButton(
      doc,
      'agy-console-prompt-ref-style',
      ref.style === 'anchor'
        ? CONSOLE_PROMPTS_REF_ANCHOR_TEXT
        : CONSOLE_PROMPTS_REF_FULL_TEXT,
    );
    style.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.refStyle);
    style.setAttribute('aria-label', '切换锚点 / 全文');
    style.disabled = readonly;
    style.addEventListener('click', () => {
      if (disposed || readonly) return;
      togglePromptRefStyle(ref.source, ref.itemId);
    });
    const drop = createButton(
      doc,
      'agy-console-prompt-ref-remove',
      '×',
    );
    drop.title = CONSOLE_PROMPTS_REF_REMOVE_TITLE;
    drop.setAttribute('aria-label', CONSOLE_PROMPTS_REF_REMOVE_TITLE);
    drop.disabled = readonly;
    drop.addEventListener('click', () => {
      if (disposed || readonly) return;
      togglePromptReference(ref.source, ref.itemId);
    });
    const actions = createNode(doc, 'div', 'agy-console-prompt-ref-actions');
    actions.append(style, drop);
    card.append(actions);
    return card;
  };

  /** 尾部紧凑触发条：关闭 / 每轮 / 隔 N 轮 / 仅手动 + 隔 N 输入 + 下轮触发。 */
  const renderPromptTailTriggerRow = (): HTMLElement => {
    const cfg = promptConfigOrEmpty();
    // 跟随全局默认：轮次模式只读，但「⚡ 下轮触发」始终可用（仍可预约该对话）。
    const readonly = isPromptFollowingGlobal();
    const row = createNode(doc, 'div', 'agy-console-prompt-tail-row');
    const left = createNode(doc, 'div', 'agy-console-prompt-tail-left');
    const modes = createNode(
      doc,
      'div',
      'agy-console-pill-group agy-console-prompt-tail-modes',
    );
    modes.setAttribute('role', 'group');
    for (const mode of CONSOLE_PROMPTS_TAIL_MODE_LABELS) {
      const active = cfg.tail.mode === mode.value;
      const button = createButton(
        doc,
        'agy-console-pill' + (active ? ' is-active' : ''),
        mode.label,
      );
      button.dataset.value = mode.value;
      button.dataset.agyAction = CONSOLE_PROMPTS_ACTIONS.tailMode;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.disabled = readonly;
      button.addEventListener('click', () => {
        if (disposed || readonly) return;
        pickPromptTailMode(mode.value);
      });
      modes.append(button);
    }
    left.append(modes);

    if (cfg.tail.mode === 'interval') {
      const wrap = createNode(doc, 'label', 'agy-console-prompt-interval');
      const input = createNode(
        doc,
        'input',
        'agy-console-prompt-interval-input',
      );
      input.type = 'number';
      input.min = String(TAIL_INTERVAL_MIN);
      input.max = String(TAIL_INTERVAL_MAX);
      input.step = '1';
      input.value = String(cfg.tail.intervalTurns);
      input.setAttribute('aria-label', CONSOLE_PROMPTS_INTERVAL_ARIA);
      input.disabled = readonly;
      input.addEventListener('change', () => {
        if (disposed || readonly) return;
        updatePromptInterval(input.value);
      });
      wrap.append(
        input,
        createNode(
          doc,
          'span',
          'agy-console-prompt-interval-unit',
          CONSOLE_PROMPTS_INTERVAL_UNIT_TEXT,
        ),
      );
      left.append(wrap);
    }

    row.append(left);

    const trigger = createButton(
      doc,
      'agy-console-prompt-trigger' + (promptTailPending ? ' is-pending' : ''),
      promptTailBusy
        ? CONSOLE_PROMPTS_TRIGGER_BUSY_TEXT
        : promptTailPending
          ? CONSOLE_PROMPTS_TRIGGER_PENDING_TEXT
          : CONSOLE_PROMPTS_TRIGGER_TEXT,
    );
    trigger.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.triggerNow);
    trigger.disabled = promptTailBusy;
    trigger.setAttribute('aria-pressed', promptTailPending ? 'true' : 'false');
    if (promptTailPending) {
      trigger.title = CONSOLE_PROMPTS_TRIGGER_CANCEL_TITLE;
    }
    trigger.addEventListener('click', () => {
      if (disposed || promptTailBusy) return;
      void triggerPromptTail();
    });
    row.append(trigger);
    return row;
  };

  /**
   * 尾部提醒的「同时重灌酒馆完整预设」轻巧开关行。
   *
   * 绑定 `config.tail.includeFullPreset`：点击即保存，失败自动回滚并 toast。
   */
  const renderPromptTailFullPresetRow = (): HTMLElement => {
    const cfg = promptConfigOrEmpty();
    const enabled = cfg.tail.includeFullPreset === true;
    const row = createNode(doc, 'div', 'agy-console-prompt-full-preset');
    const text = createNode(doc, 'div', 'agy-console-prompt-full-preset-text');
    text.append(
      createNode(
        doc,
        'div',
        'agy-console-prompt-full-preset-title',
        CONSOLE_PROMPTS_FULL_PRESET_TITLE,
      ),
      createNode(
        doc,
        'div',
        'agy-console-prompt-full-preset-sub',
        enabled
          ? CONSOLE_PROMPTS_FULL_PRESET_ON_TEXT
          : CONSOLE_PROMPTS_FULL_PRESET_OFF_TEXT,
      ),
    );
    const toggle = createButton(
      doc,
      'agy-console-prompt-toggle' + (enabled ? ' is-on' : ''),
      '',
    );
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', enabled ? 'true' : 'false');
    toggle.setAttribute('aria-label', CONSOLE_PROMPTS_FULL_PRESET_TITLE);
    toggle.dataset.agyAction = CONSOLE_PROMPTS_ACTIONS.tailFullPreset;
    toggle.disabled = isPromptFollowingGlobal();
    toggle.append(createNode(doc, 'span', 'agy-console-prompt-toggle-knob'));
    toggle.addEventListener('click', () => {
      if (disposed || isPromptFollowingGlobal()) return;
      togglePromptTailFullPreset();
    });
    row.append(text, toggle);
    return row;
  };

  const renderPromptSubBlock = (
    title: string,
    count: number,
  ): { block: HTMLElement; list: HTMLElement } => {
    const block = createNode(doc, 'div', 'agy-console-prompt-subblock');
    const head = createNode(doc, 'div', 'agy-console-prompt-subhead');
    head.append(
      createNode(doc, 'span', 'agy-console-prompt-subtitle', title),
      createNode(
        doc,
        'span',
        'agy-console-prompt-subcount',
        '(' + String(count) + ')',
      ),
    );
    const list = createNode(doc, 'div', 'agy-console-prompt-sub-list');
    block.append(head, list);
    return { block, list };
  };

  const renderPromptSection = (section: PromptLayerSection): HTMLElement => {
    const panel = createNode(doc, 'section', 'agy-console-prompt-section');
    panel.dataset.promptSection = section;
    panel.append(renderPromptSectionHead(section));
    if (section === 'tail') {
      panel.append(renderPromptTailTriggerRow(), renderPromptTailFullPresetRow());
    }
    const banner = renderPromptRawBanner(section);
    if (banner) panel.append(banner);
    if (section !== 'tail') {
      panel.append(renderPromptItemList(section, promptItems(section), true));
      return panel;
    }

    const cfg = promptConfigOrEmpty();
    const refs = renderPromptSubBlock(
      CONSOLE_PROMPTS_REF_BLOCK_TITLE,
      cfg.tail.refs.length,
    );
    if (cfg.tail.refs.length === 0) {
      refs.list.append(
        createNode(
          doc,
          'div',
          'agy-console-prompt-empty',
          CONSOLE_PROMPTS_EMPTY_REFS_TEXT,
        ),
      );
    } else {
      for (const ref of cfg.tail.refs) {
        const card = renderPromptRefCard(ref);
        if (card) refs.list.append(card);
      }
    }
    const own = renderPromptSubBlock(
      CONSOLE_PROMPTS_OWN_BLOCK_TITLE,
      cfg.tail.ownItems.length,
    );
    own.list.append(renderPromptItemList('tail', cfg.tail.ownItems, false));
    panel.append(refs.block, own.block);
    return panel;
  };

  /* ---------------- 第 5 页签：Raw 视图渲染 ---------------- */

  const renderPromptGuardBox = (): HTMLElement =>
    createNode(
      doc,
      'div',
      'agy-console-prompt-guard',
      promptGuardrailText || CONSOLE_PROMPTS_GUARD_FALLBACK_TEXT,
    );

  const renderPromptRawPanel = (section: PromptLayerSection): HTMLElement => {
    const panel = createNode(doc, 'section', 'agy-console-prompt-raw-panel');
    panel.dataset.promptSection = section;
    panel.id = 'agy-console-prompt-raw-' + section;
    const head = createNode(doc, 'div', 'agy-console-prompt-raw-head');
    const titles = createNode(doc, 'div', 'agy-console-prompt-raw-titles');
    titles.append(
      createNode(
        doc,
        'span',
        'agy-console-prompt-raw-title',
        promptSectionName(section),
      ),
    );
    const value = promptRawDraft[section];
    const info = detectRawUnrecognized(section, value, promptConfigOrEmpty());
    const badge = createNode(
      doc,
      'span',
      'agy-console-prompt-unrec' + (info.hasUnrecognized ? '' : ' agy-hidden'),
      CONSOLE_PROMPTS_RAW_UNRECOGNIZED_TEXT,
    );
    badge.dataset.strayCount = String(info.strayCount);
    promptRawUnrecNodes[section] = badge;
    titles.append(badge);
    if (section === 'systemPrompt') {
      const guard = createButton(
        doc,
        'agy-console-prompt-guard-toggle',
        CONSOLE_PROMPTS_GUARD_TOGGLE_TEXT,
      );
      guard.setAttribute(
        'data-agy-action',
        CONSOLE_PROMPTS_ACTIONS.guardToggle,
      );
      guard.setAttribute('aria-expanded', promptGuardVisible ? 'true' : 'false');
      guard.addEventListener('click', () => {
        if (disposed) return;
        promptGuardVisible = !promptGuardVisible;
        render();
      });
      titles.append(guard);
    }
    const effectiveRawBytes =
      section === 'agents'
        ? computeEffectiveAgentsBytes(value)
        : utf8ByteLength(value);
    const bytes = createNode(
      doc,
      'span',
      'agy-console-prompt-bytes' +
        (section === 'agents' && effectiveRawBytes > AGENTS_MD_MAX_BYTES
          ? ' is-over'
          : ''),
      section === 'agents'
        ? formatPromptAgentsBytes(effectiveRawBytes)
        : formatPromptBytes(effectiveRawBytes),
    );
    promptRawByteNodes[section] = bytes;
    head.append(titles, bytes);
    panel.append(head);
    if (section === 'systemPrompt' && promptGuardVisible) {
      panel.append(renderPromptGuardBox());
    }
    const area = createNode(
      doc,
      'textarea',
      'agy-console-prompt-raw-textarea' +
        (promptRawTakeover ? '' : ' is-readonly'),
    );
    area.rows = section === 'agents' ? 5 : 4;
    area.value = value;
    area.placeholder = CONSOLE_PROMPTS_EMPTY_CONTENT_TEXT;
    area.setAttribute('data-prompt-raw', section);
    area.readOnly = !promptRawTakeover;
    area.addEventListener('input', () => {
      if (disposed) return;
      onPromptRawInput(section, area.value);
    });
    panel.append(area);
    return panel;
  };

  const renderPromptsRaw = (): HTMLElement => {
    const readonly = isPromptFollowingGlobal();
    const root = createNode(
      doc,
      'div',
      'agy-console-prompts-raw agy-console-prompt-sections' +
        (readonly ? ' is-readonly' : ''),
    );
    const bar = createNode(doc, 'div', 'agy-console-prompt-raw-bar');
    const dirty = isPromptRawDirty();
    const status = createNode(
      doc,
      'span',
      'agy-console-prompt-raw-status' +
        (dirty ? ' is-dirty' : promptRawTakeover ? ' is-free' : ''),
      !promptRawTakeover
        ? CONSOLE_PROMPTS_RAW_STATUS_READONLY_TEXT
        : dirty
          ? CONSOLE_PROMPTS_RAW_STATUS_DIRTY_TEXT
          : CONSOLE_PROMPTS_RAW_STATUS_FREE_TEXT,
    );
    promptRawStatusNode = status;
    bar.append(status);

    const notice = createNode(
      doc,
      'span',
      'agy-console-prompt-raw-notice' +
        (promptRawNotice ? '' : ' agy-hidden') +
        (promptRawNotice?.tone === 'error' ? ' is-error' : ''),
      promptRawNotice ? promptRawNotice.text : '',
    );
    promptRawNoticeNode = notice;
    bar.append(notice);

    const actions = createNode(doc, 'div', 'agy-console-prompt-raw-actions');
    const save = createButton(
      doc,
      'agy-console-btn is-primary agy-console-prompt-raw-save',
      promptSaving
        ? CONSOLE_PROMPTS_RAW_SAVE_BUSY_TEXT
        : CONSOLE_PROMPTS_RAW_SAVE_TEXT,
    );
    save.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.rawSave);
    save.hidden = !promptRawTakeover;
    save.disabled = promptSaving || readonly;
    save.addEventListener('click', () => {
      if (disposed || promptSaving || readonly) return;
      void savePromptRaw();
    });
    promptRawSaveNode = save;

    const toggle = createButton(
      doc,
      'agy-console-btn agy-console-prompt-raw-edit',
      promptRawTakeover
        ? CONSOLE_PROMPTS_RAW_EXIT_TEXT
        : CONSOLE_PROMPTS_RAW_ENTER_TEXT,
    );
    toggle.setAttribute(
      'data-agy-action',
      CONSOLE_PROMPTS_ACTIONS.rawToggleEdit,
    );
    toggle.disabled = readonly;
    toggle.addEventListener('click', () => {
      if (disposed || readonly) return;
      togglePromptRawTakeover();
    });
    actions.append(save, toggle);
    bar.append(actions);
    root.append(bar);
    for (const section of PROMPT_SECTIONS) {
      root.append(renderPromptRawPanel(section));
    }
    return root;
  };

  /* ---------------- 第 5 页签：会话作用域下拉框 + 状态条 ---------------- */

  /**
   * 顶部会话切换下拉框（32px，与「提示词编辑器 | Raw」胶囊完全平齐）。
   *
   * 选项：第 1 项固定为全局默认，后续为服务端候选（当前对话前缀 / 已定制标记）。
   */
  const renderPromptScopeSelect = (): HTMLElement => {
    const select = createNode(
      doc,
      'select',
      'agy-console-select agy-console-prompt-scope-select',
    );
    select.id = CONSOLE_PROMPTS_SCOPE_SELECT_ID;
    select.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.scopeSelect);
    select.setAttribute('aria-label', CONSOLE_PROMPTS_SCOPE_SELECT_ARIA);
    const globalOption = createNode(
      doc,
      'option',
      '',
      CONSOLE_PROMPTS_SCOPE_GLOBAL_LABEL,
    );
    globalOption.value = 'global';
    select.append(globalOption);
    for (const option of promptScopeMenuOptions()) {
      const node = createNode(doc, 'option', '', formatPromptScopeOptionLabel(option));
      node.value = 'chat:' + option.chatKey;
      select.append(node);
    }
    try {
      select.value = promptScopeSelectValue();
    } catch {
      // 极老宿主对 value 赋值抛错时保持第 1 项，绝不影响渲染。
    }
    select.addEventListener('change', () => onPromptScopeSelectChange(select));
    return select;
  };

  /**
   * 会话状态条：仅在「具体对话 + 服务端明确启用多对话能力」时渲染。
   *
   * - 跟随全局：3 枚 26px 紧凑按钮（复制定制 / 空白定制 / 编辑全局默认）；
   * - 已定制：1 枚「恢复跟随全局」，第 1 次点击原地武装、5 秒内第 2 次才提交。
   */
  const renderPromptScopeBar = (): HTMLElement | null => {
    if (promptScope !== 'chat' || !promptScopeChatKey) return null;
    if (!promptScopeMultiChatCapable) return null;
    const following = isPromptFollowingGlobal();
    const bar = createNode(
      doc,
      'div',
      'agy-console-prompt-scope-bar ' + (following ? 'is-follow' : 'is-custom'),
    );
    bar.dataset.scopeMode = following ? 'follow' : 'custom';
    bar.dataset.scopeChatKey = promptScopeChatKey;
    const text = createNode(doc, 'div', 'agy-console-prompt-scope-bar-text');
    text.append(
      createNode(
        doc,
        'div',
        'agy-console-prompt-scope-bar-title',
        following
          ? CONSOLE_PROMPTS_SCOPE_FOLLOW_TEXT
          : CONSOLE_PROMPTS_SCOPE_CUSTOM_TEXT,
      ),
      createNode(
        doc,
        'div',
        'agy-console-prompt-scope-bar-desc',
        following
          ? CONSOLE_PROMPTS_SCOPE_FOLLOW_DESC
          : CONSOLE_PROMPTS_SCOPE_CUSTOM_DESC,
      ),
    );
    const actions = createNode(doc, 'div', 'agy-console-prompt-scope-bar-actions');
    if (following) {
      const copy = createButton(
        doc,
        'agy-console-btn is-primary agy-console-prompt-scope-copy-global',
        CONSOLE_PROMPTS_SCOPE_COPY_GLOBAL_TEXT,
      );
      copy.setAttribute(
        'data-agy-action',
        CONSOLE_PROMPTS_ACTIONS.scopeCopyGlobal,
      );
      copy.disabled = promptScopeBusy;
      copy.addEventListener('click', () => {
        if (disposed || promptScopeBusy) return;
        void requestPromptScopeOverride('enable', 'global');
      });
      const startEmpty = createButton(
        doc,
        'agy-console-btn agy-console-prompt-scope-start-empty',
        CONSOLE_PROMPTS_SCOPE_START_EMPTY_TEXT,
      );
      startEmpty.setAttribute(
        'data-agy-action',
        CONSOLE_PROMPTS_ACTIONS.scopeStartEmpty,
      );
      startEmpty.disabled = promptScopeBusy;
      startEmpty.addEventListener('click', () => {
        if (disposed || promptScopeBusy) return;
        void requestPromptScopeOverride('enable', 'empty');
      });
      const editGlobal = createButton(
        doc,
        'agy-console-btn agy-console-prompt-scope-edit-global',
        CONSOLE_PROMPTS_SCOPE_EDIT_GLOBAL_TEXT,
      );
      editGlobal.setAttribute(
        'data-agy-action',
        CONSOLE_PROMPTS_ACTIONS.scopeEditGlobal,
      );
      editGlobal.disabled = promptScopeBusy;
      editGlobal.addEventListener('click', () => {
        if (disposed || promptScopeBusy) return;
        switchPromptScopeToGlobal();
      });
      actions.append(copy, startEmpty, editGlobal);
    } else {
      const armed = promptScopeResetArmed;
      const reset = createButton(
        doc,
        'agy-console-btn agy-console-prompt-scope-reset' +
          (armed ? ' is-armed' : ''),
        armed
          ? CONSOLE_PROMPTS_SCOPE_RESET_ARMED_TEXT
          : CONSOLE_PROMPTS_SCOPE_RESET_TEXT,
      );
      reset.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.scopeReset);
      reset.setAttribute('data-armed', armed ? 'true' : 'false');
      reset.disabled = promptScopeBusy;
      reset.addEventListener('click', () => {
        if (disposed || promptScopeBusy) return;
        onPromptScopeResetClick();
      });
      // 失焦自动解除武装：绝不让确认窗口跨控件残留。
      reset.addEventListener('blur', () => {
        if (disposed || !promptScopeResetArmed) return;
        clearPromptScopeResetArm();
        if (opened && activeTab === 'prompts') render();
      });
      actions.append(reset);
    }
    bar.append(text, actions);
    return bar;
  };

  /* ---------------- 第 5 页签：总入口 ---------------- */

  const renderPromptsBar = (): HTMLElement => {
    const bar = createNode(
      doc,
      'div',
      'agy-console-prompts-bar agy-console-prompt-topbar',
    );
    const topbarLeft = createNode(
      doc,
      'div',
      'agy-console-prompt-topbar-left',
    );
    const group = createNode(
      doc,
      'div',
      'agy-console-pill-group agy-console-prompts-view',
    );
    group.setAttribute('role', 'group');
    for (const view of Object.keys(
      CONSOLE_PROMPTS_VIEW_LABELS,
    ) as ConsolePromptsView[]) {
      const active = view === promptView;
      const button = createButton(
        doc,
        'agy-console-pill' + (active ? ' is-active' : ''),
        CONSOLE_PROMPTS_VIEW_LABELS[view],
      );
      button.dataset.value = view;
      button.dataset.agyAction = CONSOLE_PROMPTS_ACTIONS.view;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.addEventListener('click', () => {
        if (disposed) return;
        setPromptView(view);
      });
      group.append(button);
    }
    // 同一排依次放置：分段胶囊 + 紧邻其旁的 32px 会话切换下拉框（视觉完全平齐）。
    topbarLeft.append(group, renderPromptScopeSelect());
    bar.append(topbarLeft);
    if (promptSaving) {
      bar.append(
        createNode(
          doc,
          'span',
          'agy-console-prompts-state agy-console-prompt-topbar-state',
          CONSOLE_PROMPTS_SAVING_TEXT,
        ),
      );
    } else if (promptNotice) {
      bar.append(
        createNode(
          doc,
          'span',
          'agy-console-prompts-state agy-console-prompt-topbar-state ' +
            (promptNotice.tone === 'ok' ? 'agy-console-ok' : 'agy-console-error'),
          promptNotice.text,
        ),
      );
    }
    return bar;
  };

  const renderPromptsLoadError = (): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-console-prompts-error');
    card.append(
      createNode(
        doc,
        'p',
        'agy-console-error',
        promptLoadError || CONSOLE_PROMPTS_LOAD_FAILED_TEXT,
      ),
    );
    const retry = createButton(
      doc,
      'agy-console-btn',
      CONSOLE_PROMPTS_RETRY_TEXT,
    );
    retry.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.retry);
    retry.disabled = promptLoading;
    retry.addEventListener('click', () => {
      if (disposed || promptLoading) return;
      promptLoadError = '';
      void loadPromptLayers(true);
    });
    card.append(retry);
    return card;
  };

  const formatToolSourceLabel = (kind?: ToolPromptSourceKind): string => {
    if (kind === 'active_preset') return '当前预设';
    if (kind === 'preset_json') return '预设 JSON';
    return '自定义';
  };

  const renderToolPromptsSection = (): HTMLElement => {
    const panel = createNode(doc, 'section', 'agy-console-tool-section');
    panel.dataset.promptSection = 'toolPrompts';

    const items = promptToolItems();
    const mode = promptToolMode();
    const readPolicy = promptToolReadPolicy();
    const isAlwaysRead = readPolicy === 'always';
    const skillFormatOn = mode === 'skill_format' || mode === 'native_skill';
    const nativeSkillOn = mode === 'native_skill';
    const enabledItems = getEnabledToolPrompts(items);
    const catalogBytes =
      enabledItems.length > 0
        ? utf8ByteLength(
            compileToolPromptCatalog(
              enabledItems,
              promptLibraryScopeDir || undefined,
              mode,
              readPolicy,
            ),
          )
        : 0;
    const readonly = isPromptFollowingGlobal();

    const head = createNode(doc, 'div', 'agy-console-prompt-head');
    const titleGroup = createNode(doc, 'div', 'agy-console-prompt-head-title');
    titleGroup.append(
      createNode(doc, 'h2', 'agy-console-prompt-section-title', '按需工具提示词（read_file）'),
      renderPromptInfoButton('toolPrompts'),
    );
    const meta = createNode(doc, 'div', 'agy-console-prompt-head-meta');
    const metaText =
      enabledItems.length === 0
        ? '0 条启用'
        : nativeSkillOn
          ? '已启用 ' +
            String(enabledItems.length) +
            ' 条 · 原生 Skill（授权 ' +
            formatPromptBytes(catalogBytes) +
            '）'
          : skillFormatOn
            ? '已启用 ' +
              String(enabledItems.length) +
              ' 条 · SKILL.md 目录 ' +
              formatPromptBytes(catalogBytes)
            : '已启用 ' + String(enabledItems.length) + ' 条 · 目录 ' + formatPromptBytes(catalogBytes);
    if (promptSysDirty && promptSysServerValue) {
      meta.append(
        createNode(doc, 'span', 'agy-console-prompt-bytes', '提示词设置已更改'),
        renderPromptRefreshSessionButton(),
      );
    }
    meta.append(createNode(doc, 'span', 'agy-console-prompt-bytes', metaText));
    head.append(titleGroup, meta);
    panel.append(head);

    const modeRow = createNode(doc, 'div', 'agy-console-tool-mode-row');

    const skillFormatChip = createNode(doc, 'div', 'agy-console-tool-mode-chip');
    skillFormatChip.append(
      createNode(doc, 'span', 'agy-console-tool-mode-label', 'SKILL.md 格式封装'),
    );
    const skillFormatToggle = createButton(
      doc,
      'agy-console-prompt-toggle' + (skillFormatOn ? ' is-on' : ''),
      '',
    );
    skillFormatToggle.setAttribute('role', 'switch');
    skillFormatToggle.setAttribute('aria-checked', skillFormatOn ? 'true' : 'false');
    skillFormatToggle.setAttribute('aria-label', 'SKILL.md 格式封装');
    skillFormatToggle.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolModeSkillFormat);
    skillFormatToggle.disabled = readonly || promptSaving;
    skillFormatToggle.append(createNode(doc, 'span', 'agy-console-prompt-toggle-knob'));
    skillFormatToggle.addEventListener('click', () => {
      if (disposed || readonly || promptSaving) return;
      togglePromptToolSkillFormat();
    });
    skillFormatChip.append(skillFormatToggle);

    const nativeSkillChip = createNode(doc, 'div', 'agy-console-tool-mode-chip');
    nativeSkillChip.append(
      createNode(doc, 'span', 'agy-console-tool-mode-label', '注册为原生 Skill'),
    );
    const nativeSkillToggle = createButton(
      doc,
      'agy-console-prompt-toggle' + (nativeSkillOn ? ' is-on' : ''),
      '',
    );
    nativeSkillToggle.setAttribute('role', 'switch');
    nativeSkillToggle.setAttribute('aria-checked', nativeSkillOn ? 'true' : 'false');
    nativeSkillToggle.setAttribute('aria-label', '注册为原生 Skill');
    nativeSkillToggle.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolModeNativeSkill);
    nativeSkillToggle.disabled = readonly || promptSaving;
    nativeSkillToggle.append(createNode(doc, 'span', 'agy-console-prompt-toggle-knob'));
    nativeSkillToggle.addEventListener('click', () => {
      if (disposed || readonly || promptSaving) return;
      togglePromptToolNativeSkill();
    });
    nativeSkillChip.append(nativeSkillToggle);

    modeRow.append(skillFormatChip, nativeSkillChip);
    panel.append(modeRow);

    const actionsBar = createNode(doc, 'div', 'agy-console-tool-actions');
    const readPresetBtn = createButton(doc, 'agy-console-btn', '一键读取当前预设');
    readPresetBtn.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolReadPreset);
    readPresetBtn.disabled = readonly || promptSaving;
    readPresetBtn.addEventListener('click', () => {
      if (disposed || readonly || promptSaving) return;
      handleReadActivePresetClick();
    });

    const fileInput = createNode(doc, 'input', 'agy-hidden');
    fileInput.type = 'file';
    fileInput.accept = '.json';
    fileInput.setAttribute('aria-hidden', 'true');
    fileInput.dataset.agyRole = 'tool-preset-file-input';
    fileInput.addEventListener('change', () => {
      const files = (fileInput as unknown as { files?: ArrayLike<File> | null }).files;
      const file = files && files.length > 0 ? files[0] : null;
      if (!file) return;
      const fileName = typeof file.name === 'string' ? file.name : '';
      const readPromise =
        typeof (file as unknown as { text?: () => Promise<string> }).text === 'function'
          ? (file as unknown as { text: () => Promise<string> }).text()
          : new Promise<string>((resolve, reject) => {
              try {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result ?? ''));
                reader.onerror = () => reject(new Error('文件读取失败'));
                reader.readAsText(file);
              } catch (err) {
                reject(err);
              }
            });
      void readPromise
        .then((text) => {
          handleImportPresetJsonText(text, fileName);
        })
        .catch(() => {
          toast('读取预设 JSON 文件失败，请重试。');
        })
        .finally(() => {
          try {
            fileInput.value = '';
          } catch {
            // 忽略只读重置异常。
          }
        });
    });

    const importJsonBtn = createButton(doc, 'agy-console-btn', '导入预设 JSON');
    importJsonBtn.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolImportJson);
    importJsonBtn.disabled = readonly || promptSaving;
    importJsonBtn.addEventListener('click', () => {
      if (disposed || readonly || promptSaving) return;
      try {
        fileInput.click();
      } catch {
        // 忽略模拟环境未实现 click。
      }
    });

    const addCustomBtn = createButton(doc, 'agy-console-btn is-primary', '+ 添加自定义条目');
    addCustomBtn.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolAddCustom);
    addCustomBtn.disabled = readonly || promptSaving;
    addCustomBtn.addEventListener('click', () => {
      if (disposed || readonly || promptSaving) return;
      openPromptToolDialog('add');
    });

    const policyToggle = createNode(
      doc,
      'div',
      'agy-console-tool-policy-toggle' + (readonly || promptSaving ? ' is-disabled' : ''),
    );
    policyToggle.setAttribute('data-agy-policy', readPolicy);

    const onDemandLabel = createButton(
      doc,
      'agy-console-tool-policy-label' + (!isAlwaysRead ? ' is-active' : ' is-muted'),
      '按需读取',
    );
    onDemandLabel.disabled = readonly || promptSaving;
    onDemandLabel.setAttribute('data-agy-policy-option', 'on_demand');
    onDemandLabel.addEventListener('click', () => {
      if (disposed || readonly || promptSaving) return;
      updatePromptToolReadPolicy('on_demand');
    });

    const policySwitchWrap = createNode(
      doc,
      'label',
      'agy-console-switch agy-console-tool-policy-switch',
    );
    const policyCheckbox = createNode(doc, 'input', 'agy-console-switch-input');
    policyCheckbox.type = 'checkbox';
    policyCheckbox.checked = isAlwaysRead;
    policyCheckbox.disabled = readonly || promptSaving;
    policyCheckbox.setAttribute('role', 'switch');
    policyCheckbox.setAttribute('aria-checked', isAlwaysRead ? 'true' : 'false');
    policyCheckbox.setAttribute('aria-label', '工具提示词读取策略：按需读取或强制读取');
    policyCheckbox.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolReadPolicy);
    policyCheckbox.addEventListener('change', () => {
      if (disposed || readonly || promptSaving) return;
      updatePromptToolReadPolicy(policyCheckbox.checked ? 'always' : 'on_demand');
    });
    const policyTrack = createNode(doc, 'span', 'agy-console-switch-track');
    policySwitchWrap.append(policyCheckbox, policyTrack);

    const alwaysLabel = createButton(
      doc,
      'agy-console-tool-policy-label' + (isAlwaysRead ? ' is-active' : ' is-muted'),
      '强制读取',
    );
    alwaysLabel.disabled = readonly || promptSaving;
    alwaysLabel.setAttribute('data-agy-policy-option', 'always');
    alwaysLabel.addEventListener('click', () => {
      if (disposed || readonly || promptSaving) return;
      updatePromptToolReadPolicy('always');
    });

    policyToggle.append(onDemandLabel, policySwitchWrap, alwaysLabel);
    actionsBar.append(readPresetBtn, importJsonBtn, addCustomBtn, policyToggle, fileInput);
    panel.append(actionsBar);

    const list = createNode(doc, 'div', 'agy-console-prompt-list agy-console-tool-list');
    if (items.length === 0) {
      list.append(
        createNode(
          doc,
          'div',
          'agy-console-prompt-empty',
          '暂未添加按需工具提示词，可一键读取当前预设、导入预设 JSON 或添加自定义条目。',
        ),
      );
    } else {
      for (const item of items) {
        const metrics = measureToolPromptText(item.content);
        const card = createNode(
          doc,
          'div',
          'agy-console-prompt-item agy-console-tool-item' + (item.enabled ? '' : ' is-disabled'),
        );
        card.dataset.toolPromptId = item.id;

        const toggle = createButton(
          doc,
          'agy-console-prompt-toggle' + (item.enabled ? ' is-on' : ''),
          '',
        );
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', item.enabled ? 'true' : 'false');
        toggle.setAttribute('aria-label', '启用 ' + (item.name || item.id));
        toggle.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolToggle);
        toggle.dataset.toolPromptId = item.id;
        toggle.disabled = readonly || promptSaving;
        toggle.append(createNode(doc, 'span', 'agy-console-prompt-toggle-knob'));
        toggle.addEventListener('click', () => {
          if (disposed || readonly || promptSaving) return;
          togglePromptToolItem(item.id);
        });

        const info = createNode(doc, 'div', 'agy-console-prompt-item-info');
        const titleRow = createNode(doc, 'div', 'agy-console-tool-item-title-row');
        titleRow.append(
          createNode(doc, 'span', 'agy-console-prompt-item-name', item.name || item.id),
          createNode(
            doc,
            'span',
            'agy-console-tool-source-badge',
            formatToolSourceLabel(item.source?.kind),
          ),
          createNode(
            doc,
            'span',
            'agy-console-tool-metrics' + (metrics.exceedsWarning ? ' is-warn' : ''),
            formatPromptBytes(metrics.bytes) + ' · ' + String(metrics.lines) + ' 行',
          ),
        );
        if (metrics.exceedsWarning) {
          const warnBadge = createNode(
            doc,
            'span',
            'agy-console-tool-warn-badge',
            '⚠ 可能截断',
          );
          warnBadge.title = '单条超过 42 KB 或 720 行，单次 read_file 可能触发截断，建议拆分。';
          titleRow.append(warnBadge);
        }
        const trimmedDesc = item.description.trim();
        const itemDescText = isAlwaysRead
          ? trimmedDesc
            ? '说明：' + trimmedDesc
            : '默认必读（首次回复前读取）'
          : '触发条件：' + (trimmedDesc || '按标题判断');
        info.append(
          titleRow,
          createNode(doc, 'div', 'agy-console-tool-item-desc', itemDescText),
        );

        const itemActions = createNode(doc, 'div', 'agy-console-prompt-item-actions');
        const editBtn = createButton(doc, 'agy-console-btn', '编辑');
        editBtn.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolEdit);
        editBtn.dataset.toolPromptId = item.id;
        editBtn.disabled = readonly || promptSaving;
        editBtn.addEventListener('click', () => {
          if (disposed || readonly || promptSaving) return;
          openPromptToolDialog('edit', item.id);
        });

        const armed = promptToolDeleteArmedId === item.id;
        const removeBtn = createButton(
          doc,
          'agy-console-btn' + (armed ? ' is-danger' : ''),
          armed ? '确认删除' : '删除',
        );
        removeBtn.setAttribute('data-agy-action', CONSOLE_PROMPTS_ACTIONS.toolRemove);
        removeBtn.dataset.toolPromptId = item.id;
        removeBtn.disabled = readonly || promptSaving;
        removeBtn.addEventListener('click', () => {
          if (disposed || readonly || promptSaving) return;
          removePromptToolItem(item.id);
        });

        itemActions.append(editBtn, removeBtn);
        card.append(toggle, info, itemActions);
        list.append(card);
      }
    }
    panel.append(list);
    return panel;
  };

  const renderPromptsTab = (): void => {
    promptRawStatusNode = null;
    promptRawSaveNode = null;
    promptRawNoticeNode = null;
    promptRawByteNodes = {};
    promptRawUnrecNodes = {};
    promptInfoAnchorNodes = {};

    const root = createNode(doc, 'div', 'agy-console-prompts');
    root.id = CONSOLE_PROMPTS_ROOT_ID;
    root.append(renderPromptsBar());
    if (promptConfig) {
      // 会话状态条只在载荷到达后渲染，避免加载瞬间闪出错误的作用域提示。
      const scopeBar = renderPromptScopeBar();
      if (scopeBar) root.append(scopeBar);
    }
    if (!promptConfig) {
      if (promptLoadError) {
        root.append(renderPromptsLoadError());
      } else {
        root.append(
          createNode(
            doc,
            'p',
            'agy-console-hint agy-console-prompts-loading',
            CONSOLE_PROMPTS_LOADING_TEXT,
          ),
        );
      }
      body.append(root);
      return;
    }
    if (promptLoadError) {
      root.append(
        createNode(doc, 'p', 'agy-console-error', promptLoadError),
      );
    }
    if (promptView === 'raw') {
      root.append(renderPromptsRaw());
    } else {
      const wrap = createNode(
        doc,
        'div',
        'agy-console-prompts-blocks agy-console-prompt-sections' +
          (isPromptFollowingGlobal() ? ' is-readonly' : ''),
      );
      for (const section of PROMPT_SECTIONS) {
        wrap.append(renderPromptSection(section));
      }
      wrap.append(renderToolPromptsSection());
      root.append(wrap);
    }
    body.append(root);
    syncPromptRawLiveNodes();
  };

  /* ---------------- 总渲染 ---------------- */

  const render = (renderOptions?: { resetScroll?: boolean }): void => {
    if (disposed) return;
    const prevScrollTop =
      Number((body as unknown as { scrollTop?: number }).scrollTop) || 0;
    clearButton = null;
    nodeDeleteButtons.clear();
    quotaRefreshButton = null;
    quotaRefreshButtons = [];
    accountQuotaRefreshButtons = [];
    accountRefreshButtons = [];
    quotaCooldownHints = [];
    accountCooldownHints = [];
    authCardNode = null;
    authCodeNode = null;
    rankCardHost = null;
    rankKindGroup = null;
    rankSortGroup = null;

    for (const [tab, button] of tabButtons) {
      const active = tab === activeTab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.dataset.active = active ? 'true' : 'false';
    }

    body.replaceChildren();
    body.dataset.tab = activeTab;
    if (activeTab === 'usage') renderUsageTab();
    else if (activeTab === 'details') renderDetailsTab();
    else if (activeTab === 'control') renderControlTab();
    else if (activeTab === 'prompts') renderPromptsTab();
    else renderLogsTab();

    if (
      (activeTab === 'usage' && usageLoading) ||
      (activeTab === 'details' && detailsLoading)
    ) {
      body.classList.add('is-loading');
    } else {
      body.classList.remove('is-loading');
    }

    // 同 Tab 内重绘保留滚动位置；只有切 Tab / 首次打开才归零。
    body.scrollTop = renderOptions?.resetScroll ? 0 : prevScrollTop;

    // 重绘后节点引用已换新：就地同步按钮的加载态与冷却短提示（零请求、零倒计时）。
    paintQuotaButton();
    paintAccountBusy();
    paintCooldownHints();
    // 第 5 页签的弹窗遮罩层与弹窗壳体同生命周期，必须随主渲染一并重建。
    renderPromptOverlay();
  };

  /* ---------------- 打开 / 关闭 / 切换 ---------------- */

  /**
   * 记录当前正在编辑的保活输入区（重绘前调用）。
   *
   * 返回 null 表示焦点不在保活草稿上，无需任何恢复动作。
   */
  const captureEditingFocus = ():
    | 'textarea'
    | 'interval'
    | 'autoRefreshTurns'
    | 'autoRefreshContext'
    | null => {
    try {
      const active = (doc.activeElement ?? null) as HTMLElement | null;
      if (!active) return null;
      if (keepAliveTextareaNode && active === (keepAliveTextareaNode as unknown)) {
        return 'textarea';
      }
      if (keepAliveIntervalNode && active === (keepAliveIntervalNode as unknown)) {
        return 'interval';
      }
      if (autoRefreshTurnsInputNode && active === (autoRefreshTurnsInputNode as unknown)) {
        return 'autoRefreshTurns';
      }
      if (autoRefreshContextInputNode && active === (autoRefreshContextInputNode as unknown)) {
        return 'autoRefreshContext';
      }
      return null;
    } catch {
      return null;
    }
  };

  /**
   * 重绘后把焦点还回对应的编辑输入框（并把光标复位到末尾）。
   *
   * 红线：只做本地 DOM 聚焦与光标复位，绝不触发任何请求、绝不改动草稿内容。
   */
  const restoreEditingFocus = (
    kind: 'textarea' | 'interval' | 'autoRefreshTurns' | 'autoRefreshContext' | null,
  ): void => {
    if (!kind) return;
    try {
      const target =
        kind === 'textarea'
          ? (keepAliveTextareaNode as unknown as HTMLElement | null)
          : kind === 'interval'
            ? (keepAliveIntervalNode as unknown as HTMLElement | null)
            : kind === 'autoRefreshTurns'
              ? (autoRefreshTurnsInputNode as unknown as HTMLElement | null)
              : (autoRefreshContextInputNode as unknown as HTMLElement | null);
      if (!target) return;
      (target as unknown as { focus?: () => void }).focus?.();
      const selectable = target as unknown as {
        setSelectionRange?: (start: number, end: number) => void;
        value?: unknown;
      };
      if (kind === 'textarea' && typeof selectable.setSelectionRange === 'function') {
        const length = String(selectable.value ?? '').length;
        selectable.setSelectionRange(length, length);
      }
    } catch {
      // 聚焦失败绝不打断主链路。
    }
  };

  /**
   * 当前焦点是否停在控制台内「正在输入且已有内容」的可编辑控件上。
   *
   * 这类情形下按 Esc 一律只 `blur()`（放弃本次按键的关闭语义），
   * 绝不让人类辛辛苦苦粘贴进来的授权码 / 筛选词随窗口一起消失。
   */
  const shouldProtectDraftFocus = (): boolean => {
    try {
      const active = (doc.activeElement ?? null) as HTMLElement | null;
      if (!active || !modal.contains(active as unknown as Node)) return false;
      const tag = String(active.tagName ?? '').toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
      // 选择框没有「草稿」概念（选完即生效），一律放行关闭。
      if (tag === 'SELECT') return false;
      const value = String((active as HTMLInputElement).value ?? '');
      const hasContent = value.trim().length > 0;
      // Batch 2：控制中心的保活草稿输入区（多行文本框 / 间隔输入框）只要持焦，
      // 第一次 Esc 一律只失焦，绝不因为「还没打字」就把整个控制台一并关掉。
      if (
        active === (keepAliveTextareaNode as unknown) ||
        active === (keepAliveIntervalNode as unknown) ||
        active === (autoRefreshTurnsInputNode as unknown) ||
        active === (autoRefreshContextInputNode as unknown)
      ) {
        return true;
      }
      const isEditing =
        typeof (active as unknown as { setSelectionRange?: unknown }).setSelectionRange ===
          'function' && hasContent;
      return hasContent || isEditing;
    } catch {
      // 任何环境异常都不影响关闭主链路。
      return false;
    }
  };

  /** Esc 优先放弃草稿焦点：只收起输入态，绝不关闭弹窗、绝不丢内容。 */
  const blurActiveDraft = (): boolean => {
    try {
      const active = (doc.activeElement ?? null) as HTMLElement | null;
      if (!active || typeof active.blur !== 'function') return false;
      active.blur();
      return true;
    } catch {
      return false;
    }
  };

  const onDocumentKeyDown = (event: Event): void => {
    const key = (event as KeyboardEvent).key;
    if (key !== 'Escape' && key !== 'Esc') return;
    if (nodeDialog) {
      if (!nodeDialog.saving) {
        clearNodeExportPairingArm();
        nodeDialog = null;
        try {
          event.preventDefault?.();
        } catch {
          // 合成事件缺少 preventDefault 时忽略。
        }
        render();
      }
      return;
    }
    // 第 5 页签：Esc 优先关闭「未保存确认框 / 工具导入或编辑弹窗 / 添加编辑弹窗」，其次是 ⓘ 气泡。
    if (promptUnsavedOpen || promptToolImportDialog || promptToolDialog || promptDialog) {
      if (promptUnsavedOpen) {
        promptUnsavedOpen = false;
        promptUnsavedError = '';
        promptPendingLeave = null;
      } else if (promptToolImportDialog) {
        promptToolImportDialog = null;
      } else if (promptToolDialog) {
        promptToolDialog = null;
      } else {
        promptDialog = null;
      }
      try {
        event.preventDefault?.();
      } catch {
        // 合成事件缺少 preventDefault 时忽略。
      }
      render();
      return;
    }
    if (promptInfoKey) {
      closePromptInfo();
      try {
        event.preventDefault?.();
      } catch {
        // 合成事件缺少 preventDefault 时忽略。
      }
      return;
    }
    if (!opened) return;
    // 收边态下 Esc 绝不关闭：边缘标签必须一直停靠到人类主动展开为止。
    if (docked) return;
    // 焦点保护：正在输入且有内容时，第一次 Esc 只失焦（保留草稿），
    // 再按一次（此时焦点已不在输入框上）才真正关闭弹窗。
    if (shouldProtectDraftFocus() && blurActiveDraft()) {
      try {
        event.preventDefault?.();
      } catch {
        // 合成事件缺少 preventDefault 时忽略。
      }
      return;
    }
    close();
  };

  const open = (initialTab?: ConsoleTab, opts?: { restoreDetails?: boolean }): void => {
    if (disposed) return;
    const wasDocked = docked;
    // 收边态下再点「控制台」：先展开悬浮窗，而不是立刻关闭。
    if (docked) undock();
    const targetTab: ConsoleTab =
      initialTab !== undefined
        ? normalizeTab(initialTab)
        : wasDocked
          ? activeTab
          : (rememberedTab ?? readRememberedTabFromStorage() ?? DEFAULT_CONSOLE_TAB);
    activeTab = targetTab;
    rememberTab(activeTab);
    opened = true;
    backdrop.classList.remove('agy-hidden');
    backdrop.dataset.open = 'true';
    backdrop.dataset.docked = 'false';
    modal.classList.remove('agy-hidden');
    modal.dataset.open = 'true';
    modal.dataset.docked = 'false';
    dockTab.classList.add('agy-hidden');
    dockTab.dataset.open = 'false';
    ensureInitialPosition();
    doc.addEventListener('keydown', onDocumentKeyDown);
    render({ resetScroll: true });
    scheduleQuotaCooldownTick();
    paintQuotaButton();
    paintAccountBusy();
    // 仅在打开弹窗时单次请求当前 Tab 对应数据（绝不轮询）。
    if (activeTab === 'usage') {
      void loadUsage(period);
      if (!nodesLoaded) void loadNodes();
    }
    if (activeTab === 'details') {
      if (opts?.restoreDetails && detailsDashboard) {
        body.scrollTop = detailsScroll;
      } else void loadDetails(detailsPeriod);
      if (!nodesLoaded) void loadNodes();
    }
    // 控制中心：同样只在真正打开时单次拉取网页登录与局域网状态（绝不后台轮询）。
    if (activeTab === 'control') {
      void loadAuthStatus();
      void loadLanAccessStatus();
      if (!nodesLoaded) void loadNodes();
    }
    // 诊断日志：只在真正打开且停在该 Tab 时单次拉取（绝不后台轮询）。
    if (activeTab === 'logs') void loadLogs();
    // 提示词编排：首次真正停在「提示词编排」时才按需单次读取。
    if (activeTab === 'prompts') ensurePromptLayersLoaded();
  };

  const closeInternal = (): void => {
    if (!opened) return;
    rememberTab(activeTab);
    resetArchiveConfirmation();
    opened = false;
    updateEpoch++;
    clearUpgradeArm();
    leaveNodeView();
    for (const cancel of cancelRecovery.values()) cancel();
    pending.clear();
    notices.clear();
    statusLoaded = false;
    docked = false;
    autoRefreshDraft = null;
    autoRefreshDirty = false;
    autoRefreshNotice = null;
    backdrop.classList.add('agy-hidden');
    backdrop.dataset.open = 'false';
    backdrop.dataset.docked = 'false';
    modal.classList.remove('agy-hidden');
    modal.dataset.open = 'false';
    modal.dataset.docked = 'false';
    dockTab.classList.add('agy-hidden');
    dockTab.dataset.open = 'false';
    doc.removeEventListener('keydown', onDocumentKeyDown);
    clearArmedUntil = 0;
    lanWizardMode = 'closed';
    lanPasswordDraft = '';
    // 关窗即取消「每轮无状态」的确认态：绝不让武装窗口跨窗口残留。
    clearStatelessConfirm();
    keepAliveEditing = false;
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
    // 定点清理重启看门狗：**仅当并未处于重启等待中**（restarting === false）时
    // 才取消。重启进行中关闭弹窗时看门狗必须继续跑完，这样才能在 SSE 重连
    // 收不到新 HELLO 时给出「服务重连超时」提示；重开后 notifyServiceRestarted
    // 或看门狗自身的到期回调都会把 restarting 复位。
    if (restartWatchdog !== null && !restarting) {
      clearTimeout(restartWatchdog);
      restartWatchdog = null;
    }
    // 关窗即彻底清理冷却短提示的定时器并隐藏提示，绝不留悬挂回调。
    hideCooldownHints('quota');
    hideCooldownHints('account');
    // 第 5 页签：关窗即收起气泡与弹窗，并解除「未识别内容」二次确认武装态。
    closePromptInfo();
    promptDialog = null;
    promptToolDialog = null;
    promptToolImportDialog = null;
    promptUnsavedOpen = false;
    promptUnsavedError = '';
    promptPendingLeave = null;
    clearPromptDiscardArm();
    // 会话作用域的原地二次确认同样绝不允许跨窗口残留。
    clearPromptScopeResetArm();
    clearPromptToolDeleteArm();
    clearNodeDeleteArm();
    clearNodeExportPairingArm();
    clearLogoutArm();
    nodeDialog = null;
    nodesNotice = null;
    authNotice = null;
    lanNotice = null;
    keepAliveNotice = null;
    keepAliveNowNotice = null;
    promptNotice = null;
    promptRawNotice = null;
    controlSubView = 'main';
  };

  /**
   * 关闭弹窗（带 Raw 未保存离开拦截）。
   *
   * 未做改动 / 不在自由编辑：直接关闭并静默退出自由编辑；
   * 确有未保存改动：先弹三按钮确认框，人类裁决后再继续本次关闭。
   */
  const close = (): void => {
    if (!opened) return;
    if (!requestPromptLeave(() => closeInternal())) return;
    closeInternal();
  };

  /** 真正落地一次跨 Tab 切换（已通过 Raw 未保存离开闸门）。 */
  const applyTab = (next: ConsoleTab): void => {
    resetArchiveConfirmation();
    activeTab = next;
    rememberTab(next);
    modeConfirmExpanded = false;
    if (next !== 'control') {
      clearLogoutArm();
      clearUpgradeArm();
      leaveNodeView();
      controlSubView = 'main';
      clearNodeDeleteArm();
    }
    // 只有真正跨 Tab 切换才把滚动位置归零。
    render({ resetScroll: true });
    // 切换 Tab 时单次按需请求对应数据（绝不轮询）。
    if (next === 'usage') {
      void loadUsage(period);
      if (!nodesLoaded) void loadNodes();
    }
    if (next === 'details') {
      void loadDetails(detailsPeriod);
      if (!nodesLoaded) void loadNodes();
    }
    // 切到控制中心：单次拉取网页登录与局域网状态，绝不重复轮询。
    if (next === 'control') {
      void loadAuthStatus();
      void loadLanAccessStatus();
      if (!nodesLoaded) void loadNodes();
    }
    // 切到提示词编排：首次切入才按需单次读取。
    if (next === 'prompts') ensurePromptLayersLoaded();
    // 切到诊断日志：单次按需拉取，同样绝不重复轮询。
    if (next === 'logs') void loadLogs();
  };

  const setTab = (tab: ConsoleTab): void => {
    const next = normalizeTab(tab);
    if (activeTab === next) {
      // 同一个 Tab 内点击：保留滚动位置原地重绘。
      render();
      return;
    }
    // 离开「提示词编排」的 Raw 自由编辑前统一走未保存离开闸门。
    if (!requestPromptLeave(() => applyTab(next))) return;
    applyTab(next);
  };

  attach(closeButton as unknown as EventTargetLike, 'click', () => {
    close();
  });
  attach(dockButton as unknown as EventTargetLike, 'click', () => {
    dock();
  });
  attach(dockTab as unknown as EventTargetLike, 'click', () => {
    // 纵向拖动后松手的那一下不算点击，绝不误触发展开。
    if (dockDragged) {
      dockDragged = false;
      return;
    }
    undock();
  });
  // 非阻塞悬浮层：外层遮罩透明穿透，绝不因点击空白处误关弹窗。

  /* ---------------- 视口尺寸变化：竖屏转横屏瞬间自动收敛 ---------------- */

  /**
   * 视口尺寸变化后按新视口重算尺寸与位置。
   *
   * 手机竖屏转横屏时可用高度会骤降（例如 844x390），若不重算，
   * 已打开的弹窗会保持旧的大尺寸并越出屏幕边界。
   */
  const onViewportResize = (): void => {
    if (disposed || !opened || docked) return;
    applySize(
      preferredWidth > 0 ? preferredWidth : CONSOLE_MODAL_DEFAULT_WIDTH,
      preferredHeight > 0 ? preferredHeight : CONSOLE_MODAL_DEFAULT_HEIGHT,
    );
    if (hasPosition && !userMovedPosition) {
      const view = readViewport();
      const left = Math.max(
        CONSOLE_VIEWPORT_GUTTER,
        Math.round((view.width - currentWidth) / 2),
      );
      const top = Math.max(
        CONSOLE_VIEWPORT_GUTTER,
        Math.round((view.height - currentHeight) / 2),
      );
      applyPosition(left, top);
      return;
    }
    if (hasPosition) applyPosition(currentLeft, currentTop);
  };
  attach(win as unknown as EventTargetLike, 'resize', onViewportResize);

  return {
    root: backdrop,
    open,
    openAddNode: () => {
      if (disposed) return;
      open('control');
      openNodeDialog('add');
    },
    close,
    dock,
    undock,
    isDocked: () => docked,
    toggle: (initialTab?: ConsoleTab) => {
      if (opened && !docked) close();
      else open(initialTab);
    },
    // 收边态下面板已隐藏：对外语义上不再算「打开」，
    // 外部状态栏再点「控制台」时 open() 会先展开，而不是立刻关闭。
    isOpen: () => opened && !docked,
    getActiveTab: () => activeTab,
    getActivePeriod: () => period,
    invalidateUsage,
    invalidatePromptLayers,
    getDetailsPeriod: () => detailsPeriod,
    updateState: (patch: ConsoleModalStatePatch) => {
      if (!patch || typeof patch !== 'object') return;
      applyAgyFlags(patch);
      if (patch.engineMode === 'acp' || patch.engineMode === 'safe') {
        engineMode = patch.engineMode;
      }
      if (typeof patch.lockedByEnv === 'boolean') lockedByEnv = patch.lockedByEnv;
      if (typeof patch.canRestartService === 'boolean') {
        canRestartService = patch.canRestartService;
      }
      if (typeof patch.acpSessionId === 'string') {
        acpSessionId = patch.acpSessionId.trim();
      }
      if (typeof patch.bindingSummary === 'string') {
        bindingSummary = patch.bindingSummary.trim();
      }
      if ('contextUsage' in patch) {
        contextUsage = normalizeAcpContextUsage(patch.contextUsage);
      }
      if (patch.activeNodeId?.trim() && patch.activeNodeId.trim() !== activeNodeId) resetNodeLogin();
      if (!isAuthActionPending() && 'quota' in patch && patch.quota !== undefined) {
        quota = patch.quota;
        if (patch.quota && typeof patch.quota.cooldownRemainingSec === 'number' && patch.quota.cooldownRemainingSec > 0) {
          syncQuotaCooldown(patch.quota.cooldownRemainingSec);
        }
      }
      if (typeof patch.statusText === 'string') statusText = patch.statusText.trim();
      if (typeof patch.selectedModel === 'string') selectedModel = patch.selectedModel.trim();
      if (typeof patch.compatAssistantPrefill === 'boolean') {
        compatAssistantPrefill = patch.compatAssistantPrefill;
      }
      if (patch.acpSessionPolicy !== undefined) {
        sessionPolicy = normalizeAcpSessionPolicy(patch.acpSessionPolicy);
      }
      if (typeof patch.acpAutoCleanOnDirty === 'boolean' && !autoCleanSaving) {
        autoCleanOnDirty = patch.acpAutoCleanOnDirty;
      }
      if (patch.acpAutoRefresh !== undefined) {
        const incoming = normalizeAcpAutoRefreshConfig(patch.acpAutoRefresh);
        autoRefreshSaved = incoming;
        if (!autoRefreshDirty && !autoRefreshSaving) {
          autoRefreshDraft = null;
        }
      }
      if (
        typeof patch.sessionTurnCount === 'number' &&
        Number.isFinite(patch.sessionTurnCount)
      ) {
        sessionTurnCount = Math.max(0, Math.trunc(patch.sessionTurnCount));
      }
      // 编辑保护：用户正在输入保活草稿（或输入框持焦）时，后台 SSE 的推送
      // 绝不粗暴覆盖正在打字的草稿；草稿与服务端回执完全一致时顺手清空。
      if (patch.acpKeepAlive !== undefined) {
        const incoming = normalizeAcpKeepAliveConfig(patch.acpKeepAlive);
        keepAliveSaved = incoming;
        if (!keepAliveEditing && !keepAliveSaving && keepAliveDraft) {
          if (keepAliveConfigsEqual(keepAliveDraft, incoming)) keepAliveDraft = null;
        }
      }
      // ⚡ 立刻保活预约态：SSE 推送（`false ↔ true`）必须**即时**同步按钮，
      // 但不覆盖正在进行的本地请求（请求回执自己会落定最终态）。
      if (typeof patch.keepAlivePendingOnce === 'boolean' && !keepAliveNowBusy) {
        keepAlivePendingOnce = patch.keepAlivePendingOnce;
      }
      if (typeof patch.keepAliveChatKey === 'string') {
        const rawChatKey = patch.keepAliveChatKey.trim();
        const nextChatKey = isPlaceholderPromptChatKey(rawChatKey) ? '' : rawChatKey;
        const chatChanged = nextChatKey !== keepAliveChatKey;
        keepAliveChatKey = nextChatKey;
        if (chatChanged) {
          // 酒馆外部切聊：Raw 有未保存草稿时绝不丢弃，作用域先保持原样，
          // 等人类在未保存确认框里处理完再切换（草稿永远属于原对话）。
          const canSwitchScope = !isPromptRawDirty();
          if (canSwitchScope) {
            // 新对话就绪 → 自动选中该对话；回到大厅 → 回到全局默认。
            promptScope = nextChatKey ? 'chat' : 'global';
            promptScopeChatKey = nextChatKey;
            promptScopeHasOverride = false;
            promptScopeHasActiveSession = false;
            promptScopeHasActiveSessionKnown = false;
            promptSysDirty = false;
            clearPromptScopeResetArm();
            promptDialog = null;
            promptPassthroughConfirm = null;
          }
          if (promptLoaded) {
            if (opened && activeTab === 'prompts' && canSwitchScope) {
              // 保留 promptLoadSeq 竞态防护：迟到旧响应绝不覆盖新对话。
              refreshPromptRecentChats();
              void loadPromptLayers(true);
            } else if (!(opened && activeTab === 'prompts')) {
              promptConfig = null;
              promptLoaded = false;
              // 使在途旧请求失效，避免它把上一个对话的载荷写进新作用域。
              if (promptLoading) {
                promptLoadSeq += 1;
                promptLoading = false;
              }
            }
          }
        }
      }
      if (typeof patch.currentSessionId === 'string') {
        currentSessionId = patch.currentSessionId.trim();
      }
      if (!isAuthActionPending()) {
        if (typeof patch.accountLabel === 'string') {
          accountLabel = patch.accountLabel.trim().slice(0, CONSOLE_ACCOUNT_LABEL_MAX_LENGTH);
          // 外部直接写入真实邮箱 = 明确的已登录证据；显式清空 = 明确未登录。
          // 两者都只在调用方**没有**显式下发 authenticated 时生效。
          //
          // #8 / W8 U-10：这里同样必须**每次按本次 patch 重新判定**，绝不能保留
          // 上一轮的 `authenticated = true`（否则未登录 mock 下会错误渲染成
          // 「已登录（未读到邮箱）」，正是 E2E 02 U-10 三连失败的根因）。
          if (typeof patch.authenticated !== 'boolean') authenticated = Boolean(accountLabel);
        }
        if (typeof patch.authenticated === 'boolean') {
          authenticated = patch.authenticated;
        } else if (!('accountLabel' in patch)) {
          // 既没下发邮箱也没下发布尔值：只在本次 patch 带额度且额度确实可用时
          // 才保留已登录证据，其余情况一律不改变既有状态（调用方未涉及账号）。
          if (patch.quota && patch.quota.available === true) authenticated = true;
        }
        if (authenticated || accountLabel) {
          authState = 'authenticated';
        } else if (patch.authState === 'unknown' || patch.authState === 'unauthenticated' || patch.authState === 'authenticated') {
          authState = patch.authState === 'unknown' ? 'unknown' : 'unauthenticated';
        } else if (typeof patch.authenticated === 'boolean' || 'accountLabel' in patch) {
          authState = 'unauthenticated';
        }
        if (typeof patch.accountRefreshCooldownSec === 'number') {
          syncAccountCooldown(patch.accountRefreshCooldownSec);
        }
      }
      if (typeof patch.activeNodeId === 'string') {
        const previous = usageIdentity();
        const trimmedNodeId = patch.activeNodeId.trim();
        if (trimmedNodeId) {
          activeNodeId = trimmedNodeId;
        } else if (!localNode) {
          activeNodeId = '';
          activeNodeName = '未选择节点';
          activeNodeAvailable = false;
        }
        syncNodeContext(previous);
      }
      if (typeof patch.activeNodeName === 'string' && patch.activeNodeName.trim()) {
        activeNodeName = patch.activeNodeName.trim();
      }
      if (patch.activeNodeType === 'local' || patch.activeNodeType === 'remote') {
        activeNodeType = patch.activeNodeType;
      }
      if (typeof patch.remoteNodeCount === 'number' && Number.isFinite(patch.remoteNodeCount)) {
        remoteNodeCountHint = Math.max(0, Math.trunc(patch.remoteNodeCount));
      }
      if (typeof patch.localAgyAvailable === 'boolean') {
        localNodeAvailable = localNode && patch.localAgyAvailable;
      }
      if (typeof patch.noAvailableNodes === 'boolean') {
        if (
          patch.noAvailableNodes &&
          (remoteNodes.length > 0 || activeNodeAvailable === true || localNodeAvailable === true)
        ) {
          noAvailableNodes = false;
        } else {
          noAvailableNodes = patch.noAvailableNodes;
        }
      }
      if (patch.readiness !== undefined) {
        readiness = patch.readiness ?? null;
      }
      if (typeof patch.dockerRemoteOnly === 'boolean') {
        dockerRemoteOnly = patch.dockerRemoteOnly;
      }
      if (typeof patch.multiUserUnsupported === 'boolean') {
        multiUserUnsupported = patch.multiUserUnsupported;
      }
      if ('recoveryBanner' in patch) {
        syncRecoveryBanner(patch.recoveryBanner);
      }
      // 重绘会用全新节点替换旧树，正在编辑的输入框会被摘掉。
      // 必须先把草稿写回、重新聚焦到新节点上，绝不打断人类的输入。
      if (opened) {
        const restoreFocus = captureEditingFocus();
        render();
        restoreEditingFocus(restoreFocus);
      }
    },
    notifyServiceRestarted: () => {
      if (disposed) return;
      onLocalReconnect?.();
      // 方案 A：仅在用户主动触发过「重启服务」（restarting === true）后收到重连 HELLO 才提示，
      // 普通首次加载、休眠唤醒、网络闪断重连一律静默，绝不误弹「服务已重启就绪」。
      if (!restarting) return;
      restarting = false;
      modeConfirmExpanded = false;
      if (restartWatchdog !== null) {
        clearTimeout(restartWatchdog);
        restartWatchdog = null;
      }
      void loadLanAccessStatus();
      if (opened) render();
      toast(CONSOLE_RESTART_READY_TEXT);
    },
    refreshLogsIfVisible: () => {
      if (disposed || !opened) return;
      // 不在「诊断日志」Tab 时零额外请求：只提示，不打扰后端。
      if (activeTab !== 'logs') return;
      void loadLogs();
    },
    dispose: () => {
      if (disposed) return;
      resetArchiveConfirmation();
      disposed = true;
      detach(win as unknown as EventTargetLike, 'resize', onViewportResize);
      // 第 5 页签：解绑全局点击监听、清理全部悬停 / 二次确认定时器并收起弹层。
      detach(doc as unknown as EventTargetLike, 'click', onPromptDocumentClick);
      clearPromptInfoTimers();
      clearPromptDiscardArm();
      clearPromptScopeResetArm();
      clearPromptToolDeleteArm();
      clearNodeDeleteArm();
      clearNodeExportPairingArm();
      clearLogoutArm();
      clearUpgradeArm();
      leaveNodeView();
      nodeDialog = null;
      promptDialog = null;
      promptToolDialog = null;
      promptToolImportDialog = null;
      promptUnsavedOpen = false;
      promptUnsavedError = '';
      promptPendingLeave = null;
      promptRawNotice = null;
      promptTailBusy = false;
      promptSaving = false;
      promptRefreshing = false;
      promptOverlay.replaceChildren();
      promptOverlay.classList.add('agy-hidden');
      promptInfoPopover.classList.add('agy-hidden');
      unsubscribeVersion?.();
      closeInternal();
      if (confirmTimer !== null) clearTimeout(confirmTimer);
      if (restartWatchdog !== null) clearTimeout(restartWatchdog);
      clearStatelessConfirm();
      confirmTimer = null;
      restartWatchdog = null;
      keepAliveDraft = null;
      keepAliveEditing = false;
      autoRefreshDraft = null;
      autoRefreshDirty = false;
      autoRefreshNotice = null;
      autoRefreshSaving = false;
      autoCleanSaving = false;
      keepAliveNotice = null;
      keepAliveSaving = false;
      keepAliveNowBusy = false;
      keepAliveNowNotice = null;
      keepAliveTextareaNode = null;
      keepAliveIntervalNode = null;
      keepAliveCounterNode = null;
      autoRefreshTurnsInputNode = null;
      autoRefreshContextInputNode = null;
      // dispose 同样要彻底清掉冷却短提示的定时器并隐藏提示。
      hideCooldownHints('quota');
      hideCooldownHints('account');
      backdrop.remove();
    },
  };
}
