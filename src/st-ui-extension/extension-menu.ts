/**
 * 酒馆原生「扩展程序（Extensions）」抽屉里的常驻管理面板。
 *
 * 目标：让普通用户不必打开终端 / 命令行，就能在酒馆网页里完成高频日常管理：
 * 1. 暂停 / 开启桥接（暂停时同时尝试恢复酒馆原 API）；
 * 2. 一眼看清前端版本、后端版本、运行环境与当前状态；
 * 3. 按需手动「检查更新」（**绝不后台轮询**），并在 Docker 环境下直接复制升级命令；
 * 4. 两步确认的「准备卸载」（恢复原 API + 停后端 + 展开卸载指引 + 复制卸载命令）。
 *
 * 硬红线：
 * - 只用 `textContent` 写文本，**零 innerHTML**；
 * - 零 `window.alert / confirm / prompt`，危险操作一律「原位两步点击确认」；
 * - 零 `setInterval` 后台轮询：所有网络请求只在人类真实点击时发生；
 * - 完全复用酒馆原生的 `.inline-drawer` 折叠结构，**绝不覆盖**酒馆全局的
 *   `.inline-drawer-toggle` 点击行为（否则会与酒馆自身的委托处理器互相抵消）；
 * - 用户可见文案零方向词。
 */
import { AGY_PLUGIN_VERSION } from '../shared/version.js';
import { beginCopyText } from './clipboard.js';
import type { BridgeHealthInfo, BridgeRuntimeEnv } from './bridge-client.js';

/* ------------------------------------------------------------------ *
 * 节点 ID 与文案常量（全部零方向词）
 * ------------------------------------------------------------------ */

/** 面板根节点固定 ID（幂等挂载的唯一标识）。 */
export const AGY_EXT_MENU_ROOT_ID = 'agy-ext-menu-root';
/** 首选的挂载宿主（酒馆原生扩展设置容器）。 */
export const AGY_EXT_MENU_HOST_ID = 'extensions_settings';
/** 兜底挂载宿主（部分酒馆版本 / 主题只提供该容器）。 */
export const AGY_EXT_MENU_FALLBACK_HOST_ID = 'extensions_settings2';

/** 前端扩展版本（构建期由根目录 `package.json#version` 单点注入，与 `manifest.json` 保持同步）。 */
export const EXTENSION_UI_VERSION = AGY_PLUGIN_VERSION;

/** 面板标题（与 manifest 的展示名逐字一致）。 */
export const EXT_MENU_TITLE_TEXT = 'Antigravity Tavern Bridge';
/** 运行中徽标文案。 */
export const EXT_MENU_STATUS_RUNNING_TEXT = '运行中';
/** 已暂停徽标文案。 */
export const EXT_MENU_STATUS_PAUSED_TEXT = '已暂停';
/** 后端未连接时的版本占位文案。 */
export const EXT_MENU_VERSION_UNKNOWN_TEXT = '未连接';
/** 无法识别运行环境时的文案。 */
export const EXT_MENU_ENV_UNKNOWN_TEXT = '未知';

/** 版本不一致警示条文案。 */
export const EXT_MENU_VERSION_MISMATCH_WARNING =
  '前后端版本不一致，请同步更新以避免兼容问题。';

/** 「暂停桥接」主按钮文案。 */
export const EXT_MENU_PAUSE_TEXT = '暂停桥接';
/** 「开启桥接」主按钮文案。 */
export const EXT_MENU_RESUME_TEXT = '开启桥接';
/** 「打开控制台」按钮文案。 */
export const EXT_MENU_CONSOLE_TEXT = '打开控制台';
/** 「检查更新」按钮文案。 */
export const EXT_MENU_CHECK_TEXT = '检查更新';
/** 「准备卸载」按钮文案。 */
export const EXT_MENU_UNINSTALL_TEXT = '准备卸载';
/** 「准备卸载」第二击的确认文案。 */
export const EXT_MENU_UNINSTALL_ARMED_TEXT = '确认停用并准备卸载';
/** 卸载两步确认窗口（毫秒）：超时自动复位，杜绝误触。 */
export const AGY_EXT_UNINSTALL_CONFIRM_WINDOW_MS = 4_000;

/** 「复制命令」按钮文案。 */
export const EXT_MENU_COPY_UPDATE_TEXT = '复制命令';
/** 「复制卸载命令」按钮文案。 */
export const EXT_MENU_COPY_UNINSTALL_TEXT = '复制卸载命令';
/** 复制成功反馈。 */
export const EXT_MENU_COPIED_TEXT = '已复制';
/** 复制失败反馈（局域网 HTTP / 权限被拒时引导手动选中）。 */
export const EXT_MENU_COPY_FAILED_TEXT = '复制失败，请手动选中命令';
/** 复制反馈的保持时长（毫秒）。 */
export const EXT_MENU_COPY_FLASH_MS = 1_800;

/** Docker 部署的一键升级命令（与宿主机脚本逐字一致）。 */
export const EXT_MENU_DOCKER_UPDATE_COMMAND = 'bash agy-bridge/docker-setup.sh update';
/** Docker 部署的一键卸载命令（与宿主机脚本逐字一致）。 */
export const EXT_MENU_DOCKER_UNINSTALL_COMMAND = 'bash agy-bridge/docker-setup.sh uninstall';

/** 「检查更新」：前后端一致。 */
export const EXT_MENU_CHECK_CONSISTENT_TEXT = (version: string): string =>
  '前后端版本一致（v' + version + '），当前状态正常。';
/** 「检查更新」：Docker 环境下的升级命令引导。 */
export const EXT_MENU_CHECK_DOCKER_HINT_TEXT =
  'Docker 部署可执行以下命令一键升级后端：';
/** 「检查更新」：前后端版本不一致时的同步指引。 */
export const EXT_MENU_CHECK_MISMATCH_TEXT = (
  uiVersion: string,
  pluginVersion: string,
): string =>
  '前后端版本不一致：前端 v' +
  uiVersion +
  '，后端 v' +
  pluginVersion +
  '。请把前后端同步更新到同一版本后重启酒馆。';
/** 「检查更新」：后端可达但未上报版本。 */
export const EXT_MENU_CHECK_NO_VERSION_TEXT = (uiVersion: string): string =>
  '后端未上报版本信息（前端 v' +
  uiVersion +
  '）。请把后端插件更新到同一版本后重启酒馆。';
/** 「检查更新」：后端完全不可达。 */
export const EXT_MENU_CHECK_UNREACHABLE_TEXT =
  '无法连接后端插件，请检查酒馆服务状态及 enableServerPlugins 设置。';

/** 准备卸载：Docker 环境指引。 */
export const EXT_MENU_UNINSTALL_DOCKER_TEXT =
  '后端已停用且已恢复原 API。请在 NAS 终端执行以下命令完成彻底无痛卸载' +
  '（自动切回原官方酒馆镜像、宿主机零残留）：';
/** 准备卸载：非 Docker 环境指引。 */
export const EXT_MENU_UNINSTALL_PLAIN_TEXT =
  '后端已停用且已恢复原 API。可删除 plugins/agy-tavern-bridge 与前端扩展目录后重启酒馆完成彻底卸载。';
/** 准备卸载执行中提示。 */
export const EXT_MENU_UNINSTALL_BUSY_TEXT = '正在恢复原 API 并停止后端…';
/** 准备卸载失败提示。 */
export const EXT_MENU_UNINSTALL_FAILED_TEXT = '准备卸载未完成，请稍后重试。';

/** 运行环境中文标签（未知 / 脏值统一「未知」）。 */
export function formatRuntimeEnvLabel(env: BridgeRuntimeEnv | undefined | null): string {
  switch (env) {
    case 'docker':
      return 'Docker 容器';
    case 'linux':
      return 'Linux';
    case 'windows':
      return 'Windows';
    case 'macos':
      return 'macOS';
    default:
      return EXT_MENU_ENV_UNKNOWN_TEXT;
  }
}

/* ------------------------------------------------------------------ *
 * 极简 DOM 助手（全部可空安全：Fake DOM / 真实 DOM 通吃）
 * ------------------------------------------------------------------ */

/** 事件绑定目标的最小形状。 */
interface EventTargetLike {
  addEventListener?: (type: string, listener: (event: any) => void) => void;
  removeEventListener?: (type: string, listener: (event: any) => void) => void;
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

function createButton(doc: Document, className: string, text: string): HTMLButtonElement {
  const button = createNode(doc, 'button', className, text);
  button.type = 'button';
  return button;
}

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

/**
 * 用一组新节点整体替换容器的子节点（老内核安全降级）。
 *
 * 关键点：`replaceChildren` 在极老 WebView 上可能不存在，因此这里必须**显式**
 * 判断函数是否存在——用可选调用（`?.`）会让方法缺失时静默跳过整段渲染，
 * 面板看起来「点了没反应」。
 */
function replaceChildrenSafe(host: HTMLElement, children: HTMLElement[]): void {
  const target = host as unknown as {
    replaceChildren?: (...nodes: Node[]) => void;
    children?: ArrayLike<unknown>;
    removeChild?: (child: Node) => unknown;
  };
  if (typeof target.replaceChildren === 'function') {
    try {
      target.replaceChildren(...(children as unknown as Node[]));
      return;
    } catch {
      // 继续走下面的逐节点退化路径。
    }
  }
  try {
    const existing = Array.from((target.children ?? []) as ArrayLike<unknown>);
    for (const child of existing) {
      (child as unknown as { remove?: () => void }).remove?.();
    }
  } catch {
    // 摘除失败时仍继续追加，绝不因此丢弃整段渲染。
  }
  try {
    host.append(...children);
  } catch {
    // 渲染失败绝不影响其余交互。
  }
}

/* ------------------------------------------------------------------ *
 * 公开类型
 * ------------------------------------------------------------------ */

/** 「准备卸载」回调的返回：false = 失败；健康快照 = 顺带刷新版本 / 环境。 */
export type PrepareUninstallResult =
  | boolean
  | BridgeHealthInfo
  | null
  | void;

/** mountExtensionMenu 的可注入依赖。 */
export interface MountExtensionMenuOptions {
  /** 文档对象（缺省 globalThis.document）。 */
  document?: Document;
  /**
   * 读取后端健康信息（缺省视为不可达）。
   *
   * 只在用户点击「检查更新」与启动时各调用一次，**绝无任何轮询**。
   */
  fetchHealthInfo?: () => Promise<BridgeHealthInfo | null>;
  /** 暂停桥接（失败返回 false）。 */
  onPause?: () => Promise<boolean | void> | boolean | void;
  /** 开启桥接（失败返回 false）。 */
  onResume?: () => Promise<boolean | void> | boolean | void;
  /** 打开既有「用量与控制台」弹窗（暂停 / 收起状态下同样可用）。 */
  onOpenConsole?: () => void;
  /** 恢复原 API + 停后端 + 隐藏状态栏；可顺带返回最新健康快照。 */
  onPrepareUninstall?: () =>
    | Promise<PrepareUninstallResult>
    | PrepareUninstallResult;
  /** 首屏健康快照（异步拉取结果可直接传入，避免首帧闪「未连接」）。 */
  health?: BridgeHealthInfo | null;
  /** 轻提示（缺省静默）。 */
  toast?: (message: string) => void;
  /** 卸载两步确认窗口（缺省 4 秒；单测可注入更短窗口）。 */
  uninstallConfirmWindowMs?: number;
}

/** 面板控制器句柄。 */
export interface ExtensionMenuHandle {
  /** 面板根节点（无可用文档时为 null）。 */
  root: HTMLElement | null;
  /** 幂等补挂：宿主尚未出现时返回 false，绝不抛错、绝不轮询。 */
  ensureMounted: () => boolean;
  /** 写入 / 刷新后端健康快照并重渲染。 */
  setHealth: (health: BridgeHealthInfo | null) => void;
  /** 读取当前健康快照。 */
  getHealth: () => BridgeHealthInfo | null;
  /** 直接设置暂停态（暂停 / 开启成功后的统一入口）。 */
  setPaused: (paused: boolean) => void;
  /** 当前是否处于暂停态。 */
  isPaused: () => boolean;
  /** 「准备卸载」是否处于二次确认武装态。 */
  isUninstallArmed: () => boolean;
  /** 卸载：清掉全部定时器并移除自建节点。 */
  destroy: () => void;
}

/** 「检查更新」结果种类（供单测直接断言）。 */
export type ExtMenuCheckKind =
  | 'idle'
  | 'consistent'
  | 'mismatch'
  | 'no_version'
  | 'unreachable';

/* ------------------------------------------------------------------ *
 * 挂载实现
 * ------------------------------------------------------------------ */

/**
 * 挂载「Antigravity Tavern Bridge」折叠管理面板。
 *
 * 幂等：根节点 ID 固定，重复调用会先清理旧节点再重建；宿主尚未渲染时
 * 由 {@link ExtensionMenuHandle.ensureMounted} 在后续 DOM 观察 / 初始化时补挂。
 */
export function mountExtensionMenu(
  options: MountExtensionMenuOptions = {},
): ExtensionMenuHandle {
  const doc =
    options.document ?? (globalThis as { document?: Document }).document ?? null;

  /* ---------------- 无文档环境：返回零副作用空句柄 ---------------- */
  if (!doc) {
    return {
      root: null,
      ensureMounted: () => false,
      setHealth: () => {},
      getHealth: () => null,
      setPaused: () => {},
      isPaused: () => false,
      isUninstallArmed: () => false,
      destroy: () => {},
    };
  }

  const confirmWindowMs = (() => {
    const raw = Number(options.uninstallConfirmWindowMs);
    return Number.isFinite(raw) && raw > 0
      ? Math.trunc(raw)
      : AGY_EXT_UNINSTALL_CONFIRM_WINDOW_MS;
  })();

  /* ---------------- 本地状态 ---------------- */
  let health: BridgeHealthInfo | null = options.health ?? null;
  let paused = health?.paused === true;
  let checkKind: ExtMenuCheckKind = 'idle';
  let uninstallArmed = false;
  let uninstallPrepared = false;
  let busy = false;

  /* ---------------- 定时器登记（destroy 时全量清理） ---------------- */
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let armTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => {
    if (timer === null) return;
    timers.delete(timer);
    try {
      clearTimeout(timer);
    } catch {
      // 环境不支持 clearTimeout 时直接丢弃引用即可。
    }
  };

  const setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> | null => {
    try {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
      return timer;
    } catch {
      return null;
    }
  };

  /* ---------------- 幂等：先清理同 ID 的历史节点 ---------------- */
  try {
    doc.getElementById(AGY_EXT_MENU_ROOT_ID)?.remove?.();
  } catch {
    // 清理失败不阻断重建（挂载时会再覆盖一次）。
  }

  /* ---------------- 原生折叠抽屉骨架 ---------------- */
  const root = createNode(doc, 'div', 'agy-ext-menu-root');
  root.id = AGY_EXT_MENU_ROOT_ID;

  const drawer = createNode(doc, 'div', 'inline-drawer');
  // 红线：类名必须与酒馆官方结构逐字一致，才能命中酒馆自己的委托处理器；
  // 本模块**绝不**额外绑定 .inline-drawer-toggle 的点击，避免与酒馆互相抵消。
  const toggle = createNode(
    doc,
    'div',
    'inline-drawer-toggle inline-drawer-header agy-ext-menu-toggle',
  );
  const title = createNode(doc, 'b', 'agy-ext-menu-title', EXT_MENU_TITLE_TEXT);
  const badge = createNode(
    doc,
    'span',
    'agy-ext-menu-badge',
    EXT_MENU_STATUS_RUNNING_TEXT,
  );
  badge.dataset.state = 'running';
  const toggleIcon = createNode(
    doc,
    'div',
    'inline-drawer-icon fa-solid fa-circle-chevron-down down agy-ext-menu-icon',
  );
  toggle.append(title, badge, toggleIcon);

  const content = createNode(doc, 'div', 'inline-drawer-content');
  const body = createNode(doc, 'div', 'agy-ext-menu-body');
  content.append(body);
  drawer.append(toggle, content);
  root.append(drawer);

  /* ---------------- 信息区：前端 / 后端版本、运行环境、状态 ---------------- */
  const info = createNode(doc, 'div', 'agy-ext-menu-info');
  const buildInfoRow = (
    label: string,
    valueClass: string,
  ): { row: HTMLElement; value: HTMLElement } => {
    const row = createNode(doc, 'div', 'agy-ext-menu-info-row');
    const name = createNode(doc, 'span', 'agy-ext-menu-info-label', label);
    const value = createNode(doc, 'span', 'agy-ext-menu-info-value ' + valueClass, '');
    row.append(name, value);
    info.append(row);
    return { row, value };
  };
  const uiVersionValue = buildInfoRow('前端版本', 'agy-ext-menu-ui-version').value;
  const pluginVersionValue = buildInfoRow(
    '后端版本',
    'agy-ext-menu-plugin-version',
  ).value;
  const runtimeValue = buildInfoRow('运行环境', 'agy-ext-menu-runtime').value;
  const stateValue = buildInfoRow('当前状态', 'agy-ext-menu-state').value;

  /* ---------------- 版本不一致警示条 ---------------- */
  const warn = createNode(doc, 'div', 'agy-ext-menu-warn', EXT_MENU_VERSION_MISMATCH_WARNING);
  warn.hidden = true;

  /* ---------------- 操作按钮区 ---------------- */
  const actions = createNode(doc, 'div', 'agy-ext-menu-actions');
  const toggleButton = createButton(
    doc,
    'agy-ext-menu-btn agy-ext-menu-toggle-btn',
    EXT_MENU_PAUSE_TEXT,
  );
  const consoleButton = createButton(
    doc,
    'agy-ext-menu-btn agy-ext-menu-console-btn',
    EXT_MENU_CONSOLE_TEXT,
  );
  const checkButton = createButton(
    doc,
    'agy-ext-menu-btn agy-ext-menu-check-btn',
    EXT_MENU_CHECK_TEXT,
  );
  const uninstallButton = createButton(
    doc,
    'agy-ext-menu-btn agy-ext-menu-uninstall-btn',
    EXT_MENU_UNINSTALL_TEXT,
  );
  actions.append(toggleButton, consoleButton, checkButton, uninstallButton);

  /* ---------------- 结果区（检查更新） ---------------- */
  const result = createNode(doc, 'div', 'agy-ext-menu-result');
  result.hidden = true;

  /* ---------------- 卸载指引卡片 ---------------- */
  const uninstallCard = createNode(doc, 'div', 'agy-ext-menu-uninstall-card');
  uninstallCard.hidden = true;

  body.append(info, warn, actions, result, uninstallCard);

  /* ---------------- 复制反馈（复用共享剪贴板模块） ---------------- */
  const flashCopied = (button: HTMLButtonElement, ok: boolean): void => {
    const defaultLabel = String(
      button.dataset.defaultLabel ?? button.textContent ?? '',
    );
    button.textContent = ok ? EXT_MENU_COPIED_TEXT : EXT_MENU_COPY_FAILED_TEXT;
    button.dataset.copied = ok ? 'true' : 'false';
    setTimer(() => {
      button.textContent = defaultLabel;
      button.dataset.copied = 'false';
    }, EXT_MENU_COPY_FLASH_MS);
  };

  /**
   * 绑定一枚复制按钮。
   *
   * 红线：必须在点击事件的**同步栈**内调用 {@link beginCopyText}，否则局域网
   * HTTP 下的 execCommand 降级会丢失 user activation 导致复制静默失败。
   */
  const bindCopyButton = (
    button: HTMLButtonElement,
    resolveText: () => string,
  ): void => {
    button.dataset.defaultLabel = String(button.textContent ?? '');
    attach(button as unknown as EventTargetLike, 'click', () => {
      const text = resolveText();
      if (!text) return;
      const attempt = beginCopyText(text, doc);
      flashCopied(button, attempt.immediate);
      void attempt.result.then(
        (ok) => flashCopied(button, ok),
        () => flashCopied(button, false),
      );
    });
  };

  /** 构建只读命令框 + 复制按钮（点击命令框即全选，便于手动兜底复制）。 */
  const buildCommandRow = (
    command: string,
    copyLabel: string,
  ): { row: HTMLElement; input: HTMLInputElement; button: HTMLButtonElement } => {
    const row = createNode(doc, 'div', 'agy-ext-menu-cmd-row');
    const input = createNode(doc, 'input', 'agy-ext-menu-cmd-input');
    input.type = 'text';
    input.value = command;
    input.readOnly = true;
    input.setAttribute('readonly', 'readonly');
    input.setAttribute('spellcheck', 'false');
    input.title = '点击可全选命令，便于手动复制';
    attach(input as unknown as EventTargetLike, 'click', () => {
      try {
        const target = input as unknown as { select?: () => void };
        if (typeof target.select === 'function') target.select();
      } catch {
        // 老内核不支持 select：用户仍可手动拖选。
      }
    });
    const copyButton = createButton(doc, 'agy-ext-menu-copy-btn', copyLabel);
    copyButton.dataset.command = command;
    bindCopyButton(copyButton, () => command);
    row.append(input, copyButton);
    return { row, input, button: copyButton };
  };

  /* ---------------- 渲染：信息区 + 主按钮 + 警示条 ---------------- */
  const versionsMismatch = (): boolean =>
    !!health &&
    !!health.pluginVersion &&
    health.pluginVersion !== EXTENSION_UI_VERSION;

  const renderState = (): void => {
    uiVersionValue.textContent = 'v' + EXTENSION_UI_VERSION;
    pluginVersionValue.textContent = health?.pluginVersion
      ? 'v' + health.pluginVersion
      : EXT_MENU_VERSION_UNKNOWN_TEXT;
    runtimeValue.textContent = formatRuntimeEnvLabel(health?.runtimeEnv);
    stateValue.textContent = paused
      ? EXT_MENU_STATUS_PAUSED_TEXT
      : EXT_MENU_STATUS_RUNNING_TEXT;
    stateValue.dataset.paused = paused ? 'true' : 'false';

    badge.textContent = paused
      ? EXT_MENU_STATUS_PAUSED_TEXT
      : EXT_MENU_STATUS_RUNNING_TEXT;
    badge.dataset.state = paused ? 'paused' : 'running';

    toggleButton.textContent = paused ? EXT_MENU_RESUME_TEXT : EXT_MENU_PAUSE_TEXT;
    toggleButton.title = paused
      ? '重新开启桥接：恢复状态栏并重新同步模型与会话'
      : '暂停桥接：停止后端 ACP 子进程并恢复酒馆原 API';
    toggleButton.dataset.paused = paused ? 'true' : 'false';
    toggleButton.disabled = busy;

    warn.hidden = !versionsMismatch();
  };

  /* ---------------- 渲染：检查更新结果 ---------------- */
  const resolveCheckKind = (info: BridgeHealthInfo | null): ExtMenuCheckKind => {
    if (!info || !info.ok) return 'unreachable';
    if (!info.pluginVersion) return 'no_version';
    return info.pluginVersion === EXTENSION_UI_VERSION ? 'consistent' : 'mismatch';
  };

  const renderCheckResult = (): void => {
    if (checkKind === 'idle') {
      result.hidden = true;
      return;
    }
    const children: HTMLElement[] = [];
    const text = createNode(doc, 'p', 'agy-ext-menu-result-text');
    text.dataset.kind = checkKind;
    switch (checkKind) {
      case 'consistent':
        text.textContent = EXT_MENU_CHECK_CONSISTENT_TEXT(EXTENSION_UI_VERSION);
        break;
      case 'mismatch':
        text.textContent = EXT_MENU_CHECK_MISMATCH_TEXT(
          EXTENSION_UI_VERSION,
          String(health?.pluginVersion ?? ''),
        );
        break;
      case 'no_version':
        text.textContent = EXT_MENU_CHECK_NO_VERSION_TEXT(EXTENSION_UI_VERSION);
        break;
      default:
        text.textContent = EXT_MENU_CHECK_UNREACHABLE_TEXT;
        break;
    }
    children.push(text);

    // Docker 环境且版本一致：直接给出可复制的升级命令，避免用户翻文档。
    if (checkKind === 'consistent' && health?.runtimeEnv === 'docker') {
      children.push(
        createNode(doc, 'p', 'agy-ext-menu-result-hint', EXT_MENU_CHECK_DOCKER_HINT_TEXT),
      );
      children.push(
        buildCommandRow(EXT_MENU_DOCKER_UPDATE_COMMAND, EXT_MENU_COPY_UPDATE_TEXT).row,
      );
    }
    replaceChildrenSafe(result, children);
    result.hidden = false;
  };

  /* ---------------- 渲染：卸载指引卡片 ---------------- */
  const renderUninstallCard = (): void => {
    if (!uninstallPrepared) {
      uninstallCard.hidden = true;
      return;
    }
    const isDocker = health?.runtimeEnv === 'docker';
    const children: HTMLElement[] = [
      createNode(
        doc,
        'p',
        'agy-ext-menu-uninstall-text',
        isDocker ? EXT_MENU_UNINSTALL_DOCKER_TEXT : EXT_MENU_UNINSTALL_PLAIN_TEXT,
      ),
    ];
    if (isDocker) {
      children.push(
        buildCommandRow(EXT_MENU_DOCKER_UNINSTALL_COMMAND, EXT_MENU_COPY_UNINSTALL_TEXT)
          .row,
      );
    }
    replaceChildrenSafe(uninstallCard, children);
    uninstallCard.hidden = false;
  };

  const render = (): void => {
    renderState();
    renderCheckResult();
    renderUninstallCard();
  };

  /* ---------------- 暂停 / 开启 ---------------- */
  let destroyed = false;

  const disarmUninstall = (): void => {
    uninstallArmed = false;
    if (armTimer !== null) {
      clearTimer(armTimer);
      armTimer = null;
    }
    uninstallButton.textContent = EXT_MENU_UNINSTALL_TEXT;
    uninstallButton.classList.remove('is-armed');
    uninstallButton.dataset.armed = 'false';
  };

  attach(toggleButton as unknown as EventTargetLike, 'click', () => {
    if (busy || destroyed) return;
    void (async () => {
      busy = true;
      renderState();
      try {
        if (paused) {
          const outcome = await options.onResume?.();
          // 卸载竞态：面板已 destroy 时绝不回写任何状态。
          if (destroyed || outcome === false) return;
          paused = false;
        } else {
          const outcome = await options.onPause?.();
          if (destroyed || outcome === false) return;
          paused = true;
        }
      } catch {
        // 回调自身抛错：保持原状态，绝不让 UI 停在一个假的「已切换」。
        return;
      } finally {
        busy = false;
        if (!destroyed) renderState();
      }
    })();
  });

  /* ---------------- 打开控制台（暂停态同样可用） ---------------- */
  attach(consoleButton as unknown as EventTargetLike, 'click', () => {
    if (destroyed) return;
    try {
      options.onOpenConsole?.();
    } catch {
      // 打开失败绝不影响面板其余交互。
    }
  });

  /* ---------------- 检查更新（只由人类点击触发） ---------------- */
  attach(checkButton as unknown as EventTargetLike, 'click', () => {
    if (busy || destroyed) return;
    void (async () => {
      busy = true;
      checkButton.disabled = true;
      checkButton.dataset.busy = 'true';
      try {
        const fresh = options.fetchHealthInfo
          ? await options.fetchHealthInfo()
          : null;
        if (destroyed) return;
        checkKind = resolveCheckKind(fresh);
        if (fresh) health = fresh;
        // 后端明确的暂停态优先于本地猜测（多端一致）。
        if (fresh && typeof fresh.paused === 'boolean' && fresh.ok) {
          paused = fresh.paused;
        }
      } catch {
        checkKind = 'unreachable';
      } finally {
        busy = false;
        if (!destroyed) {
          checkButton.disabled = false;
          checkButton.dataset.busy = 'false';
          render();
        }
      }
    })();
  });

  /* ---------------- 准备卸载（原位两步确认，零 window.confirm） ---------------- */
  attach(uninstallButton as unknown as EventTargetLike, 'click', () => {
    if (busy || destroyed || uninstallPrepared) return;
    // 第 1 次点击：只做原位武装，绝不下发任何网络请求。
    if (!uninstallArmed) {
      uninstallArmed = true;
      uninstallButton.textContent = EXT_MENU_UNINSTALL_ARMED_TEXT;
      uninstallButton.classList.add('is-armed');
      uninstallButton.dataset.armed = 'true';
      if (armTimer !== null) clearTimer(armTimer);
      armTimer = setTimer(() => {
        armTimer = null;
        disarmUninstall();
      }, confirmWindowMs);
      return;
    }
    // 第 2 次点击（仍在窗口内）：立即解除武装并执行真正的准备工作。
    disarmUninstall();
    void (async () => {
      busy = true;
      uninstallButton.disabled = true;
      uninstallButton.textContent = EXT_MENU_UNINSTALL_BUSY_TEXT;
      try {
        const outcome = await options.onPrepareUninstall?.();
        if (destroyed) return;
        if (outcome === false) {
          uninstallButton.disabled = false;
          uninstallButton.textContent = EXT_MENU_UNINSTALL_TEXT;
          options.toast?.(EXT_MENU_UNINSTALL_FAILED_TEXT);
          return;
        }
        if (outcome && typeof outcome === 'object') {
          health = outcome as BridgeHealthInfo;
          paused = health.paused === true;
        } else {
          // 未回报最新快照时按契约假定后端已被停用。
          paused = true;
        }
        uninstallPrepared = true;
        uninstallButton.disabled = true;
        uninstallButton.textContent = EXT_MENU_UNINSTALL_TEXT;
        render();
      } catch {
        if (destroyed) return;
        uninstallButton.disabled = false;
        uninstallButton.textContent = EXT_MENU_UNINSTALL_TEXT;
        options.toast?.(EXT_MENU_UNINSTALL_FAILED_TEXT);
      } finally {
        busy = false;
      }
    })();
  });

  /**
   * 宿主还没渲染出来时，挂一条零轮询的一次性微任务补挂。
   *
   * 只补挂一次：微任务在同一帧末尾执行，绝大多数情况下酒馆原生扩展容器
   * 已在 DOM 里；若仍未就绪，则由 acp-bootstrap 的 DOM 观察器 / 初始化时机
   * 再次调用 {@link ensureMounted}，**绝不使用 setInterval 后台轮询**。
   */
  const scheduleMountRetry = (): void => {
    try {
      void Promise.resolve().then(() => {
        if (!destroyed) ensureMounted();
      });
    } catch {
      // 微任务调度失败时静默跳过：外部仍可手动调用 ensureMounted。
    }
  };

  /* ---------------- 幂等挂载 ---------------- */
  const findHost = (): HTMLElement | null => {
    try {
      return (
        doc.getElementById(AGY_EXT_MENU_HOST_ID) ??
        doc.getElementById(AGY_EXT_MENU_FALLBACK_HOST_ID) ??
        null
      );
    } catch {
      return null;
    }
  };

  const ensureMounted = (): boolean => {
    const host = findHost();
    if (!host) return false;
    try {
      if (root.parentElement === host) return true;
      host.append(root);
      return true;
    } catch {
      return false;
    }
  };

  render();
  if (!ensureMounted()) scheduleMountRetry();

  return {
    root,
    ensureMounted,
    setHealth: (next: BridgeHealthInfo | null): void => {
      if (destroyed) return;
      health = next;
      // 后端明确的暂停态优先；快照缺失时保持本地状态，绝不误报「运行中」。
      if (next && typeof next.paused === 'boolean') paused = next.paused;
      render();
    },
    getHealth: (): BridgeHealthInfo | null => health,
    setPaused: (next: boolean): void => {
      if (destroyed) return;
      paused = next === true;
      renderState();
    },
    isPaused: (): boolean => paused,
    isUninstallArmed: (): boolean => uninstallArmed,
    destroy: (): void => {
      destroyed = true;
      for (const timer of [...timers]) clearTimer(timer);
      timers.clear();
      armTimer = null;
      uninstallArmed = false;
      try {
        root.remove();
      } catch {
        try {
          (root.parentElement as unknown as { removeChild?: (child: unknown) => void })
            ?.removeChild?.(root);
        } catch {
          // 移除失败绝不能遗留悬挂定时器（上面已全部清理）。
        }
      }
    },
  };
}
