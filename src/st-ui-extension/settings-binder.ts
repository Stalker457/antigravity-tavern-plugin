/**
 * SillyTavern 原生设置绑定。
 *
 * 只读核对（ST v1.19.0）：
 * - `main_api` 由 `#main_api` 的 change 事件驱动（`changeMainAPI` + `saveSettingsDebounced`）；
 * - `oai_settings` 由 `public/scripts/openai.js` 的 `settingsToUpdate` 映射到 DOM：
 *   `#chat_completion_source`、`#custom_api_url_text`、`#custom_model_id`、`#stream_toggle`；
 * - `chat_completion_source = 'custom'` 时后端会自动拼接 `${custom_url}/chat/completions`。
 *
 * Step 14：接入 Connection Manager（Connection Profile），无损管理插件专属连接配置。
 * - 只新增/更新 `AGY Tavern Bridge`，绝不改写用户已有的 Profile 对象；
 * - 接入时记录用户原 Profile / 散落连接字段，退出时兜底还原；
 * - 兼容 `catiecli` 这类 `exclude` 了 `api`/`api-url`/`model` 的部分字段型 Profile。
 *
 * 本模块只通过官方 DOM 控件与 `SillyTavern.getContext().saveSettingsDebounced()` 生效，
 * 不修改 ST 源码，也不接触任何 API Key 明文。
 */

export interface BridgeSettingsSnapshot {
  mainApi: string;
  chatCompletionSource: string;
  customUrl: string;
  customModel: string;
  streamOpenai: boolean;
}

export interface BridgeBinding {
  bridgeV1Url: string;
  bridgeModel: string;
  bridgeSecretId?: string;
}

export const BRIDGE_PROFILE_NAME = 'AGY Tavern Bridge';
export const BACKUP_PROFILE_NAME = 'AGY 接入前原配置';

/** Connection Profile 切换时需要排除的预设/提示词字段，避免污染用户配置。 */
const PROFILE_EXCLUDE_FIELDS = [
  'preset',
  'context',
  'instruct',
  'sysprompt',
  'reasoning-template',
  'start-reply-with',
  'stop-strings',
  'prompt-post-processing',
] as const;

const STATE_KEY = 'agy-tavern-bridge-ui';
const PROFILE_LOAD_TIMEOUT_MS = 1_500;

const EVENT_NAMES: Record<string, string> = {
  CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
  CONNECTION_PROFILE_CREATED: 'connection_profile_created',
  CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
};

/** 记录用户原连接的真实散落字段（Profile 可能只保存部分字段）。 */
export interface ProfileSnapshot {
  mainApi: string;
  chatCompletionSource: string;
  customUrl: string;
  customModel: string;
  reverseProxy: string;
  streamOpenai: boolean;
  activeSecretId: string | null;
}

export interface EnsureBridgeProfileResult {
  profileId: string | null;
  created: boolean;
  updated: boolean;
  /**
   * 仅非结构性元数据（如展示名）变化时为 false。
   *
   * 激活链路据此避免派发无意义的 `#connection_profiles` change：
   * 运行时连接字段已一致时，重放 `applyConnectionProfile()` 只会再次执行
   * `/preset` 并触发 regex 弹窗。
   */
  structuralUpdated?: boolean;
  capturedPrevious: boolean;
}

export interface SwitchProfileResult {
  ok: boolean;
  mode: 'connection_manager' | 'fallback_direct';
  activeProfileId: string | null;
  restoredProfileId: string | null;
  restoredSecretId: string | null;
  reason?: string;
  /**
   * 严格幂等命中：目标 Profile 已选中且连接字段已一致。
   *
   * 此时不会派发任何 DOM `change` / `input`，也不会调用
   * `saveSettingsDebounced()`，从根上避免 SillyTavern 的
   * `MAIN_API_CHANGED` / `PRESET_CHANGED` 副作用（正则扩展会因此弹出
   * “Preset '...' contains enabled regex scripts” toast）。
   */
  noop?: boolean;
}

export interface BridgeProfileStatus {
  hasConnectionManager: boolean;
  bridgeProfileId: string | null;
  isBridgeProfileActive: boolean;
  previousProfileId: string | null;
  previousProfileName: string | null;
  canRestore: boolean;
}

interface PluginUiState {
  bridgeProfileId?: string;
  previousProfileId?: string | null;
  backupProfileId?: string | null;
  previousLooseConnection?: ProfileSnapshot | null;
  [key: string]: unknown;
}

interface ConnectionManagerLike {
  profiles: Array<Record<string, any>>;
  selectedProfile?: string | null;
}

interface EventSourceLike {
  emit?: (event: string, ...args: any[]) => any;
  once?: (event: string, listener: (...args: any[]) => void) => any;
  removeListener?: (event: string, listener: (...args: any[]) => void) => void;
}

interface LoadedContext {
  saveSettingsDebounced?: () => void;
  chatCompletionSettings?: Record<string, any>;
  mainApi?: string;
  extensionSettings?: Record<string, any>;
  eventSource?: EventSourceLike;
  eventTypes?: Record<string, string>;
}

interface CurrentConnection {
  mainApi: string;
  chatCompletionSource: string;
  customUrl: string;
  customModel: string;
  reverseProxy: string;
  streamOpenai: boolean;
}

function getContextSafe(): LoadedContext | null {
  try {
    const st = (window as any).SillyTavern;
    if (st && typeof st.getContext === 'function') {
      return st.getContext() as LoadedContext;
    }
  } catch {
    // 上下文尚未就绪。
  }
  return null;
}

function getSelect(id: string): HTMLSelectElement | null {
  return document.querySelector<HTMLSelectElement>(`#${id}`);
}

function getInput(id: string): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(`#${id}`);
}

function saveSettings(): void {
  try {
    getContextSafe()?.saveSettingsDebounced?.();
  } catch {
    // 保存失败不应中断界面。
  }
}

function normalizeId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** 判断 URL 是否本 Bridge v1 端点（允许端口变化）。 */
export function isBridgeUrl(url: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d+\/api\/plugins\/agy-tavern-bridge\/v1\/?$/i.test(
    String(url ?? '').trim(),
  );
}

/** 读取当前桥接相关设置（只读）。 */
export function readBridgeSettings(): BridgeSettingsSnapshot {
  const context = getContextSafe();
  const settings = context?.chatCompletionSettings ?? {};
  const mainApiElement = getSelect('main_api');
  const sourceElement = getSelect('chat_completion_source');
  const urlElement = getInput('custom_api_url_text');
  const modelElement = getInput('custom_model_id');
  const streamElement = getInput('stream_toggle');

  return {
    mainApi: String(mainApiElement?.value ?? context?.mainApi ?? ''),
    chatCompletionSource: String(
      sourceElement?.value ?? settings.chat_completion_source ?? '',
    ),
    customUrl: String(urlElement?.value ?? settings.custom_url ?? ''),
    customModel: String(modelElement?.value ?? settings.custom_model ?? ''),
    streamOpenai: streamElement
      ? streamElement.checked
      : settings.stream_openai === true,
  };
}

function dispatch(target: HTMLElement, type: string): void {
  target.dispatchEvent(new Event(type, { bubbles: true }));
}

/* ------------------------------------------------------------------ *
 * API 连接状态（ST v1.19.0）
 *
 * `#api_button_openai` 点击后会请求 `POST /api/backends/chat-completions/status`，
 * 后端再向 `GET ${custom_url}/models` 探测；成功后 ST 会给
 * `.online_status_indicator` 添加 `success` 类。这里仅读取该官方 UI 信号，
 * 不接触任何密钥。
 * ------------------------------------------------------------------ */

const CONNECT_POLL_INTERVAL_MS = 80;

/** ST 是否已成功连接到当前 Chat Completion API。 */
export function isApiConnected(): boolean {
  return document.querySelector('.online_status_indicator.success') !== null;
}

/**
 * 确保 ST 已连接 Bridge API。
 *
 * 若尚未连接则点击官方 `#api_button_openai` 触发探测，并以 80ms 间隔轮询，
 * 直到出现 `.online_status_indicator.success` 或超时。
 */
export async function ensureApiConnected(timeoutMs = 5_000): Promise<boolean> {
  if (isApiConnected()) return true;

  const button = document.querySelector<HTMLElement>('#api_button_openai');
  if (!button) return false;

  try {
    button.click();
  } catch {
    return false;
  }

  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (isApiConnected()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, CONNECT_POLL_INTERVAL_MS));
  }

  return isApiConnected();
}

/**
 * 应用 Bridge 绑定（幂等）。
 *
 * 刷新页面后配置保留：所有变更最终通过 ST 原生 `saveSettingsDebounced()` 落盘。
 */
export function applyBridgeSettings(binding: BridgeBinding): void {
  const context = getContextSafe();
  const settings = context?.chatCompletionSettings;
  const bridgeUrl = normalizeBridgeUrl(binding.bridgeV1Url);
  const model = binding.bridgeModel;
  let changed = false;

  // 1) 先写 oai_settings（即使 DOM 尚未渲染也能保证内存态一致）。
  if (settings) {
    if (settings.chat_completion_source !== 'custom') {
      settings.chat_completion_source = 'custom';
      changed = true;
    }
    if (settings.custom_url !== bridgeUrl) {
      settings.custom_url = bridgeUrl;
      changed = true;
    }
    if (settings.custom_model !== model) {
      settings.custom_model = model;
      changed = true;
    }
    if (settings.stream_openai !== true) {
      settings.stream_openai = true;
      changed = true;
    }
    // 旧反代 URL 会劫持直连请求，必须一并清理。
    if (settings.reverse_proxy !== '') {
      settings.reverse_proxy = '';
      changed = true;
    }
  }

  // 2) 同步 DOM 控件，并触发 ST 原生 change/input 处理器。
  //    所有写入必须先比较，绝不重复派发同值事件：
  //    `#main_api` 的 change 会无条件 emit MAIN_API_CHANGED，进而让 regex
  //    扩展弹出「Preset ... contains enabled regex scripts」提示。
  const sourceElement = getSelect('chat_completion_source');
  if (sourceElement && sourceElement.value !== 'custom') {
    sourceElement.value = 'custom';
    dispatch(sourceElement, 'change');
    changed = true;
  }

  const urlElement = getInput('custom_api_url_text');
  if (urlElement && urlElement.value !== bridgeUrl) {
    urlElement.value = bridgeUrl;
    dispatch(urlElement, 'input');
    changed = true;
  }

  const modelElement = getInput('custom_model_id');
  if (modelElement && modelElement.value !== model) {
    modelElement.value = model;
    dispatch(modelElement, 'input');
    changed = true;
  }

  const streamElement = getInput('stream_toggle');
  if (streamElement && !streamElement.checked) {
    streamElement.checked = true;
    dispatch(streamElement, 'change');
    changed = true;
  }

  const reverseProxyElement = getInput('openai_reverse_proxy');
  if (reverseProxyElement && reverseProxyElement.value !== '') {
    reverseProxyElement.value = '';
    dispatch(reverseProxyElement, 'input');
    changed = true;
  }

  // 3) 最后切换主 API，确保 Chat Completion 面板处于激活状态。
  const mainApiElement = getSelect('main_api');
  if (mainApiElement && mainApiElement.value !== 'openai') {
    mainApiElement.value = 'openai';
    dispatch(mainApiElement, 'change');
    changed = true;
  }

  // 4) 只有真实变更才落盘（debounce 版本足够，ST 会合并短时间内的多次保存）。
  if (changed) saveSettings();
}

/* ------------------------------------------------------------------ *
 * Step 14：Connection Profile 管理
 * ------------------------------------------------------------------ */

function getExtensionSettings(): Record<string, any> | null {
  const settings = getContextSafe()?.extensionSettings;
  return settings && typeof settings === 'object' ? settings : null;
}

function getConnectionManager(): ConnectionManagerLike | null {
  const cm = getExtensionSettings()?.connectionManager;
  if (cm && typeof cm === 'object' && Array.isArray(cm.profiles)) {
    return cm as ConnectionManagerLike;
  }
  return null;
}

function getOaiSettings(): Record<string, any> | null {
  const settings = getContextSafe()?.chatCompletionSettings;
  return settings && typeof settings === 'object' ? settings : null;
}

/** 只读取插件状态，不产生任何副作用。 */
function readPluginState(): PluginUiState {
  const settings = getExtensionSettings();
  const raw = settings?.[STATE_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as PluginUiState;
}

/** 读取插件状态；缺失时初始化为对象并请求保存。 */
function ensurePluginState(): PluginUiState {
  const settings = getExtensionSettings();
  if (!settings) return {};
  const raw = settings[STATE_KEY];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as PluginUiState;
  }
  const state: PluginUiState = {};
  settings[STATE_KEY] = state;
  saveSettings();
  return state;
}

function readCurrentConnection(): CurrentConnection {
  const context = getContextSafe();
  const oai: Record<string, any> = context?.chatCompletionSettings ?? {};
  const mainApiElement = getSelect('main_api');
  const sourceElement = getSelect('chat_completion_source');
  const urlElement = getInput('custom_api_url_text');
  const modelElement = getInput('custom_model_id');
  const proxyElement = getInput('openai_reverse_proxy');
  const streamElement = getInput('stream_toggle');

  const pickString = (
    fromSettings: unknown,
    fromDom: string | undefined,
    fallback = '',
  ): string => {
    if (typeof fromSettings === 'string') return fromSettings;
    if (typeof fromDom === 'string') return fromDom;
    return fallback;
  };

  return {
    mainApi: pickString(context?.mainApi, mainApiElement?.value, 'openai'),
    chatCompletionSource: pickString(
      oai.chat_completion_source,
      sourceElement?.value,
    ),
    customUrl: pickString(oai.custom_url, urlElement?.value),
    customModel: pickString(oai.custom_model, modelElement?.value),
    reverseProxy: pickString(oai.reverse_proxy, proxyElement?.value),
    streamOpenai:
      typeof oai.stream_openai === 'boolean'
        ? oai.stream_openai
        : Boolean(streamElement?.checked),
  };
}

/** 只读查找插件专属 Profile：先按持久化 id，再按固定名称。 */
function locateBridgeProfile(
  cm: ConnectionManagerLike,
  state: PluginUiState,
): Record<string, any> | null {
  const storedId = normalizeId(state.bridgeProfileId);
  if (storedId) {
    const byId = cm.profiles.find((profile) => profile && profile.id === storedId);
    if (byId) return byId;
  }
  const byName = cm.profiles.find(
    (profile) => profile && profile.name === BRIDGE_PROFILE_NAME,
  );
  return byName ?? null;
}

function createProfileId(): string {
  try {
    const cryptoObject = (globalThis as any).crypto;
    if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
      return String(cryptoObject.randomUUID());
    }
  } catch {
    // 退化到时间戳随机串。
  }
  return `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cloneProfile(profile: Record<string, any>): Record<string, any> {
  try {
    return structuredClone(profile) as Record<string, any>;
  } catch {
    try {
      return JSON.parse(JSON.stringify(profile)) as Record<string, any>;
    } catch {
      return { ...profile };
    }
  }
}

function cloneFieldValue(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (value && typeof value === 'object') {
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  }
  return value;
}

function profileFieldEquals(current: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(current) || current.length !== expected.length) return false;
    const currentSet = new Set(current.map(String));
    return expected.every((value) => currentSet.has(String(value)));
  }
  return current === expected;
}

function buildBridgeProfilePatch(binding: BridgeBinding): Record<string, any> {
  const patch: Record<string, any> = {
    mode: 'cc',
    api: 'custom',
    'api-url': binding.bridgeV1Url.replace(/\/+$/, ''),
    model: binding.bridgeModel,
    proxy: 'None',
    exclude: [...PROFILE_EXCLUDE_FIELDS],
  };
  if (binding.bridgeSecretId) {
    patch['secret-id'] = binding.bridgeSecretId;
  }
  return patch;
}

function syncProfileOption(id: string, name: string): void {
  const select = getSelect('connection_profiles');
  if (!select) return;

  try {
    const options = Array.from(select.options ?? []);
    const existing = options.find((option) => option.value === id);
    if (existing) {
      existing.textContent = name;
      return;
    }
    const option = document.createElement('option');
    option.value = id;
    option.textContent = name;
    select.appendChild(option);
  } catch {
    // 特殊 UI 环境没有标准 select，忽略即可。
  }
}

function removeProfileOption(id: string, name?: string): void {
  const select = getSelect('connection_profiles');
  if (!select) return;
  try {
    const options = Array.from(select.options ?? []);
    for (const option of options) {
      if ((!!id && option.value === id) || (!!name && option.textContent === name)) {
        select.removeChild(option);
      }
    }
    if (!!id && select.value === id) {
      select.value = '';
    }
  } catch {
    // 忽略非标准 DOM 实现。
  }
}

function emitProfileEvent(key: string, ...args: unknown[]): void {
  const context = getContextSafe();
  const source = context?.eventSource;
  if (!source || typeof source.emit !== 'function') return;
  const eventName = context?.eventTypes?.[key] || EVENT_NAMES[key];
  if (!eventName) return;
  try {
    const result = source.emit(eventName, ...args);
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch {
    // 事件总线异常不应影响本地状态。
  }
}

/** 等待 Connection Profile 应用完成；1500ms 超时兜底，绝不卡死界面。 */
async function waitForProfileLoaded(timeoutMs = PROFILE_LOAD_TIMEOUT_MS): Promise<void> {
  const context = getContextSafe();
  const source = context?.eventSource;
  if (!source || typeof source.once !== 'function') {
    await Promise.resolve();
    return;
  }
  const eventName =
    context?.eventTypes?.CONNECTION_PROFILE_LOADED || EVENT_NAMES.CONNECTION_PROFILE_LOADED;
  if (!eventName) return;

  await new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };

    timer = setTimeout(finish, Math.max(0, timeoutMs));
    try {
      const pending = source.once!(eventName, finish);
      if (pending && typeof pending.then === 'function') {
        pending.then(() => {}, () => {});
      }
    } catch {
      finish();
    }
  });
}

interface DetachedProfilePreset {
  profile: Record<string, any>;
  hadOwn: boolean;
  value: unknown;
}

/**
 * 是否需要在该 Profile 被 ST 应用前临时摘掉 `preset`。
 *
 * SillyTavern 的 `applyConnectionProfile()` 不检查 `exclude`：只要
 * `profile.preset` 为真值就执行 `/preset`，进而触发 PRESET_CHANGED 与
 * regex 扩展的「Preset contains enabled regex scripts」弹窗。桥接 Profile
 * 自身永远不应改写用户预设；排除了 `preset` 的 Profile 同样不应执行。
 */
function shouldDetachProfilePreset(profile: Record<string, any> | null): boolean {
  if (!profile || !Object.prototype.hasOwnProperty.call(profile, 'preset')) {
    return false;
  }
  if (profile.name === BRIDGE_PROFILE_NAME) return true;
  return profileExcludes(profile, 'preset');
}

/** 派发 change 前临时移除 `profile.preset`，返回可恢复快照。 */
function detachProfilePreset(
  profile: Record<string, any> | null,
): DetachedProfilePreset | null {
  if (!shouldDetachProfilePreset(profile) || !profile) return null;
  const hadOwn = Object.prototype.hasOwnProperty.call(profile, 'preset');
  const value = profile.preset;
  delete profile.preset;
  return { profile, hadOwn, value };
}

/** 在 finally 中恢复原始 `preset`，绝不永久改写用户 Profile。 */
function restoreProfilePreset(detached: DetachedProfilePreset | null): void {
  if (!detached) return;
  if (detached.hadOwn) detached.profile.preset = detached.value;
}

function findConnectionProfile(
  cm: ConnectionManagerLike | null,
  profileId: string,
): Record<string, any> | null {
  if (!cm) return null;
  return cm.profiles.find((profile) => profile && profile.id === profileId) ?? null;
}

/**
 * 选中 Profile。
 *
 * 优先使用 ST 原生 `#connection_profiles` 的 change 流程；
 * 没有该控件（测试 / 特殊 UI）时直接写 `cm.selectedProfile`。
 */
async function selectConnectionProfile(
  profileId: string,
  force = false,
): Promise<boolean> {
  const select = getSelect('connection_profiles');
  const cm = getConnectionManager();

  // 严格幂等：Connection Manager 与 DOM 均已指向目标 Profile 时直接返回。
  // 绝不再派发 `#connection_profiles` 的 change —— 否则 ST 会完整重放
  // `applyConnectionProfile()`（包括 `/preset` 命令），导致 PRESET_CHANGED
  // 与 regex 扩展的“请重载聊天”toast 被无意义地重复触发。
  // `force` 仅用于 Profile 刚被更新 / 非 None proxy 无法从字段反推等必须
  // 让 ST 真正执行一次 `applyConnectionProfile()` 的场景。
  if (
    !force &&
    cm &&
    normalizeId(cm.selectedProfile) === profileId &&
    (!select || select.value === profileId)
  ) {
    return true;
  }

  if (select) {
    try {
      const hasOption = Array.from(select.options ?? []).some(
        (option) => option.value === profileId,
      );
      if (hasOption) {
        // Step 14-Fix9：临时摘掉 `profile.preset`，确保 ST 的
        // `applyConnectionProfile()` 不会重放 `/preset`。必须在
        // `await loaded` 之后才恢复：ST 的 Profile 应用是异步的，过早恢复
        // 仍可能被它读到 preset 并触发 PRESET_CHANGED / regex 弹窗。
        const detached = detachProfilePreset(findConnectionProfile(cm, profileId));
        try {
          // 先注册监听，避免同步触发的 change 处理器错过 LOADED 事件。
          const loaded = waitForProfileLoaded();
          select.value = profileId;
          dispatch(select, 'change');
          await loaded;
          return true;
        } finally {
          restoreProfilePreset(detached);
        }
      }
    } catch {
      // 继续走直接写 selectedProfile 的兜底路径。
    }
  }

  if (!cm) return false;
  cm.selectedProfile = profileId;
  return true;
}

/**
 * 仅当值真正变化时才派发 `change`。
 *
 * 关键：SillyTavern 的 `#main_api` change 处理器会**无条件** emit
 * `MAIN_API_CHANGED`（即便 select 的值没变），regex 扩展随即读取当前
 * 预设并弹出 “Preset '...' contains enabled regex scripts”。因此这里必须
 * 严格比较后再派发，绝不做“写入同值 + 触发事件”的伪更新。
 */
function setSelectValue(id: string, value: string): void {
  const element = getSelect(id);
  if (!element || element.value === value) return;
  element.value = value;
  dispatch(element, 'change');
}

function setInputValue(id: string, value: string): void {
  const element = getInput(id);
  if (!element || element.value === value) return;
  element.value = value;
  dispatch(element, 'input');
}

function setCheckboxValue(id: string, checked: boolean): void {
  const element = getInput(id);
  if (!element || element.checked === checked) return;
  element.checked = checked;
  dispatch(element, 'change');
}

/** 归一化 Bridge v1 URL（忽略末尾斜杠差异）。 */
function normalizeBridgeUrl(url: string): string {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

/**
 * 当前运行时连接是否已达到目标连接状态。
 *
 * 只比较真正可能触发 ST 原生副作用的字段：`main_api` / completion source /
 * custom URL / model / reverse proxy / stream。用于 activate / restore 的
 * 入口级严格幂等判定。
 */
function connectionMatchesTarget(
  current: CurrentConnection,
  target: {
    mainApi: string;
    chatCompletionSource: string;
    customUrl: string;
    customModel: string;
    reverseProxy: string;
    streamOpenai: boolean;
  },
): boolean {
  return (
    current.mainApi === target.mainApi &&
    current.chatCompletionSource === target.chatCompletionSource &&
    normalizeBridgeUrl(current.customUrl) === normalizeBridgeUrl(target.customUrl) &&
    current.customModel === target.customModel &&
    proxyValuesEqual(current.reverseProxy, target.reverseProxy) &&
    current.streamOpenai === target.streamOpenai
  );
}

/** Bridge Profile 激活后应达到的运行时连接目标。 */
function bridgeConnectionTarget(binding: BridgeBinding): {
  mainApi: string;
  chatCompletionSource: string;
  customUrl: string;
  customModel: string;
  reverseProxy: string;
  streamOpenai: boolean;
} {
  return {
    mainApi: 'openai',
    chatCompletionSource: 'custom',
    customUrl: normalizeBridgeUrl(binding.bridgeV1Url),
    customModel: binding.bridgeModel,
    reverseProxy: '',
    streamOpenai: true,
  };
}

/** 仅用于 proxy 的宽松比较：`None` / 空串都表示无代理。 */
function proxyValuesEqual(left: string, right: string): boolean {
  const normalize = (value: string): string =>
    !value || value === 'None' ? '' : String(value).trim();
  return normalize(left) === normalize(right);
}

/** 目标 Profile 的字段是否与 Bridge 绑定完全一致（避免把旧 URL / model 当 no-op）。 */
function bridgeProfileMatches(
  profile: Record<string, any>,
  binding: BridgeBinding,
): boolean {
  if (profile.mode !== 'cc') return false;
  if (profile.api !== 'custom') return false;
  if (normalizeBridgeUrl(String(profile['api-url'] ?? '')) !== normalizeBridgeUrl(binding.bridgeV1Url)) {
    return false;
  }
  if (profile.model !== binding.bridgeModel) return false;
  if (profile.proxy !== 'None') return false;
  if (binding.bridgeSecretId && profile['secret-id'] !== binding.bridgeSecretId) {
    return false;
  }
  const exclude = Array.isArray(profile.exclude)
    ? profile.exclude.map((value: unknown) => String(value))
    : [];
  return PROFILE_EXCLUDE_FIELDS.every((field) => exclude.includes(field));
}

/** 将散落连接快照写回 `oai_settings` 与原生 DOM（字段级幂等）。 */
function writeConnectionSnapshot(snapshot: ProfileSnapshot): void {
  const settings = getOaiSettings();
  if (settings) {
    if (settings.chat_completion_source !== snapshot.chatCompletionSource) {
      settings.chat_completion_source = snapshot.chatCompletionSource;
    }
    if (settings.custom_url !== snapshot.customUrl) {
      settings.custom_url = snapshot.customUrl;
    }
    if (settings.custom_model !== snapshot.customModel) {
      settings.custom_model = snapshot.customModel;
    }
    if (settings.reverse_proxy !== snapshot.reverseProxy) {
      settings.reverse_proxy = snapshot.reverseProxy;
    }
    if (settings.stream_openai !== snapshot.streamOpenai) {
      settings.stream_openai = snapshot.streamOpenai;
    }
  }

  setSelectValue('chat_completion_source', snapshot.chatCompletionSource);
  setInputValue('custom_api_url_text', snapshot.customUrl);
  setInputValue('custom_model_id', snapshot.customModel);
  setInputValue('openai_reverse_proxy', snapshot.reverseProxy);
  setCheckboxValue('stream_toggle', snapshot.streamOpenai);
  setSelectValue('main_api', snapshot.mainApi);
}

/**
 * 对“只保存部分字段”的 Profile 做兜底还原。
 *
 * ST 的 Connection Manager 对 `exclude` 中的命令不会执行，因此像 `catiecli`
 * 这样排除了 `api`/`api-url`/`model` 的 Profile 被选中后，上一轮桥接写入的
 * `custom_url` / `custom_model` 仍会残留。这里按快照逐项补回。
 */
function applyLooseFallbackForTarget(
  target: Record<string, any>,
  snapshot: ProfileSnapshot | null | undefined,
): boolean {
  if (!snapshot) return false;

  const exclude = Array.isArray(target.exclude)
    ? target.exclude.map((value: unknown) => String(value))
    : [];
  const needsApi =
    exclude.includes('api') ||
    typeof target.api !== 'string' ||
    target.api.length === 0;
  const needsUrl =
    exclude.includes('api-url') ||
    typeof target['api-url'] !== 'string' ||
    target['api-url'].length === 0;
  const needsModel =
    exclude.includes('model') ||
    typeof target.model !== 'string' ||
    target.model.length === 0;
  const needsProxy =
    exclude.includes('proxy') ||
    typeof target.proxy !== 'string' ||
    target.proxy.length === 0;

  if (!needsApi && !needsUrl && !needsModel && !needsProxy) return false;

  const settings = getOaiSettings();

  if (needsApi) {
    if (settings) {
      settings.chat_completion_source = snapshot.chatCompletionSource;
      settings.stream_openai = snapshot.streamOpenai;
    }
    setSelectValue('chat_completion_source', snapshot.chatCompletionSource);
    setCheckboxValue('stream_toggle', snapshot.streamOpenai);
    // 最后切主 API，确保 Chat Completion 面板正确激活。
    setSelectValue('main_api', snapshot.mainApi);
  }

  if (needsUrl) {
    if (settings) settings.custom_url = snapshot.customUrl;
    setInputValue('custom_api_url_text', snapshot.customUrl);
  }

  if (needsModel) {
    if (settings) settings.custom_model = snapshot.customModel;
    setInputValue('custom_model_id', snapshot.customModel);
  }

  if (needsProxy) {
    if (settings) settings.reverse_proxy = snapshot.reverseProxy;
    setInputValue('openai_reverse_proxy', snapshot.reverseProxy);
  }

  return true;
}

interface RestoreTarget {
  id: string;
  name: string;
  profile: Record<string, any>;
  source: 'previous' | 'backup';
}

function resolveRestoreTarget(
  cm: ConnectionManagerLike | null,
  state: PluginUiState,
  bridgeProfileId: string | null,
): RestoreTarget | null {
  if (!cm) return null;

  const previousId = normalizeId(state.previousProfileId);
  if (previousId && previousId !== bridgeProfileId) {
    const profile = cm.profiles.find((item) => item && item.id === previousId);
    if (profile) {
      return {
        id: previousId,
        name: typeof profile.name === 'string' ? profile.name : '',
        profile,
        source: 'previous',
      };
    }
  }

  const backupId = normalizeId(state.backupProfileId);
  if (backupId && backupId !== bridgeProfileId) {
    const profile = cm.profiles.find((item) => item && item.id === backupId);
    if (profile) {
      return {
        id: backupId,
        name: typeof profile.name === 'string' ? profile.name : '',
        profile,
        source: 'backup',
      };
    }
  }

  return null;
}

function captureLooseConnection(
  state: PluginUiState,
  current: CurrentConnection,
  previousActiveSecretId?: string | null,
): boolean {
  if (isBridgeUrl(current.customUrl)) {
    // 已经是桥接 URL，绝不能把它误存成用户原配置。
    if (
      previousActiveSecretId &&
      state.previousLooseConnection &&
      state.previousLooseConnection.activeSecretId !== previousActiveSecretId
    ) {
      state.previousLooseConnection.activeSecretId = previousActiveSecretId;
      return true;
    }
    return false;
  }

  const previous = state.previousLooseConnection;
  const previousSecret =
    typeof previous?.activeSecretId === 'string' &&
    previous.activeSecretId.length > 0
      ? previous.activeSecretId
      : null;
  const activeSecretId =
    typeof previousActiveSecretId === 'string' && previousActiveSecretId.length > 0
      ? previousActiveSecretId
      : previousSecret;

  const next: ProfileSnapshot = {
    mainApi: current.mainApi,
    chatCompletionSource: current.chatCompletionSource,
    customUrl: current.customUrl,
    customModel: current.customModel,
    reverseProxy: current.reverseProxy,
    streamOpenai: current.streamOpenai,
    activeSecretId,
  };

  // 严格幂等：快照内容完全一致时不重建对象、不触发额外的设置落盘。
  if (
    previous &&
    previous.mainApi === next.mainApi &&
    previous.chatCompletionSource === next.chatCompletionSource &&
    previous.customUrl === next.customUrl &&
    previous.customModel === next.customModel &&
    previous.reverseProxy === next.reverseProxy &&
    previous.streamOpenai === next.streamOpenai &&
    (previous.activeSecretId ?? null) === activeSecretId
  ) {
    return false;
  }

  state.previousLooseConnection = next;
  return true;
}

function createBackupProfile(
  cm: ConnectionManagerLike,
  state: PluginUiState,
  current: CurrentConnection,
  previousActiveSecretId?: string | null,
): boolean {
  const id = createProfileId();
  const profile: Record<string, any> = {
    id,
    name: BACKUP_PROFILE_NAME,
    mode: 'cc',
    api: current.chatCompletionSource || 'custom',
    'api-url': current.customUrl,
    model: current.customModel,
    proxy: 'None',
    exclude: [...PROFILE_EXCLUDE_FIELDS],
  };
  if (previousActiveSecretId) {
    profile['secret-id'] = previousActiveSecretId;
  }
  cm.profiles.push(profile);
  syncProfileOption(id, BACKUP_PROFILE_NAME);
  state.backupProfileId = id;
  emitProfileEvent('CONNECTION_PROFILE_CREATED', profile);
  return true;
}

function removeBridgeProfile(
  cm: ConnectionManagerLike,
  state: PluginUiState,
  bridgeProfileId: string | null,
): boolean {
  const ids = new Set<string>();
  if (bridgeProfileId) ids.add(bridgeProfileId);
  if (normalizeId(state.bridgeProfileId)) {
    ids.add(normalizeId(state.bridgeProfileId) as string);
  }
  for (const profile of cm.profiles) {
    if (profile && profile.name === BRIDGE_PROFILE_NAME && normalizeId(profile.id)) {
      ids.add(normalizeId(profile.id) as string);
    }
  }

  let removed = false;
  for (let index = cm.profiles.length - 1; index >= 0; index -= 1) {
    const profile = cm.profiles[index];
    if (!profile) continue;
    const id = normalizeId(profile.id);
    if ((id && ids.has(id)) || profile.name === BRIDGE_PROFILE_NAME) {
      cm.profiles.splice(index, 1);
      removed = true;
    }
  }

  for (const id of ids) removeProfileOption(id, BRIDGE_PROFILE_NAME);
  if (ids.size === 0) {
    // Profile 数组里已无桥接对象时，仍清理可能残留在下拉框里的同名 option。
    removeProfileOption('', BRIDGE_PROFILE_NAME);
  }
  if (normalizeId(cm.selectedProfile) && ids.has(normalizeId(cm.selectedProfile) as string)) {
    cm.selectedProfile = null;
  }
  delete state.bridgeProfileId;
  return removed;
}

/**
 * 确保插件专属 Connection Profile 存在且字段正确。
 *
 * 红线：绝不修改 `cm.selectedProfile`、`oai_settings` 或 DOM 连接字段；
 * 也绝不改写用户已有 Profile 对象，只新增/原地更新插件自己的对象。
 */
export function ensureBridgeConnectionProfile(
  binding: BridgeBinding,
  previousActiveSecretId?: string | null,
): EnsureBridgeProfileResult {
  const state = ensurePluginState();
  const cm = getConnectionManager();
  const current = readCurrentConnection();
  let capturedPrevious = false;
  let stateChanged = false;

  const existingBridge = cm ? locateBridgeProfile(cm, state) : null;
  const selectedId = normalizeId(cm?.selectedProfile);
  const selectedIsBridge =
    !!selectedId &&
    (selectedId === normalizeId(state.bridgeProfileId) ||
      (!!existingBridge && selectedId === normalizeId(existingBridge.id)) ||
      !!cm?.profiles.some(
        (profile) =>
          profile && profile.id === selectedId && profile.name === BRIDGE_PROFILE_NAME,
      ));

  // 1) 记录用户原 Profile（绝不把桥接自身记成 previousProfileId）。
  if (selectedId && !selectedIsBridge) {
    if (state.previousProfileId !== selectedId) {
      state.previousProfileId = selectedId;
      capturedPrevious = true;
      stateChanged = true;
    }
  }

  // 2) 记录用户真实散落连接字段（即使选中的是 catiecli 这类部分字段 Profile）。
  if (captureLooseConnection(state, current, previousActiveSecretId)) {
    capturedPrevious = true;
    stateChanged = true;
  }

  if (!cm) {
    if (stateChanged || capturedPrevious) saveSettings();
    return {
      profileId: null,
      created: false,
      updated: false,
      capturedPrevious,
    };
  }

  if (existingBridge && normalizeId(existingBridge.id)) {
    const existingId = normalizeId(existingBridge.id) as string;
    if (state.bridgeProfileId !== existingId) {
      state.bridgeProfileId = existingId;
      stateChanged = true;
    }
  }

  // 3) 没有任何选中 Profile 时，为用户散落配置创建一次性备份 Profile。
  if (!selectedId && !isBridgeUrl(current.customUrl)) {
    const backupId = normalizeId(state.backupProfileId);
    let backup = backupId
      ? cm.profiles.find((profile) => profile && profile.id === backupId)
      : undefined;
    if (!backup) {
      backup = cm.profiles.find(
        (profile) => profile && profile.name === BACKUP_PROFILE_NAME,
      );
    }
    if (backup) {
      const backupIdValue = normalizeId(backup.id);
      if (backupIdValue && state.backupProfileId !== backupIdValue) {
        state.backupProfileId = backupIdValue;
        stateChanged = true;
      }
    } else if (current.customUrl || current.customModel) {
      if (createBackupProfile(cm, state, current, previousActiveSecretId)) {
        capturedPrevious = true;
      }
    }
  }

  const patch = buildBridgeProfilePatch(binding);
  let profile = existingBridge;
  let created = false;
  let updated = false;
  let structuralUpdated = false;

  if (!profile) {
    profile = {
      id: createProfileId(),
      name: BRIDGE_PROFILE_NAME,
      ...patch,
    };
    cm.profiles.push(profile);
    state.bridgeProfileId = String(profile.id);
    syncProfileOption(String(profile.id), BRIDGE_PROFILE_NAME);
    emitProfileEvent('CONNECTION_PROFILE_CREATED', profile);
    created = true;
  } else {
    if (!normalizeId(profile.id)) {
      profile.id = createProfileId();
    }
    const oldProfile = cloneProfile(profile);

    if (typeof profile.name !== 'string' || profile.name.length === 0) {
      profile.name = BRIDGE_PROFILE_NAME;
    }

    // 名称 / 下拉框文本属于非结构元数据：仅改名时无需让 ST 重放
    // `applyConnectionProfile()`。连接 / 密钥 / 排除项才是结构性字段。
    let changed = !profileFieldEquals(oldProfile.name, profile.name);
    for (const [key, value] of Object.entries(patch)) {
      if (!profileFieldEquals(profile[key], value)) {
        profile[key] = cloneFieldValue(value);
        changed = true;
        structuralUpdated = true;
      }
    }

    if (state.bridgeProfileId !== String(profile.id)) {
      state.bridgeProfileId = String(profile.id);
      stateChanged = true;
    }
    syncProfileOption(String(profile.id), String(profile.name));

    if (changed) {
      emitProfileEvent('CONNECTION_PROFILE_UPDATED', oldProfile, profile);
      updated = true;
    }
  }

  // 未发生任何真实变更时绝不落盘，避免高频 ensure 触发设置文件抖动。
  if (created || updated || capturedPrevious || stateChanged) saveSettings();
  return {
    profileId: normalizeId(profile.id),
    created,
    updated,
    structuralUpdated,
    capturedPrevious,
  };
}

/**
 * 激活插件专属 Connection Profile（并幂等校正连接字段）。
 */
export async function activateBridgeConnectionProfile(
  binding: BridgeBinding,
  previousActiveSecretId?: string | null,
): Promise<SwitchProfileResult> {
  // 入口级严格幂等（零副作用快路径）：
  // 目标 Profile 已选中、Profile 字段与当前绑定一致、运行时连接字段也一致时，
  // 直接返回，绝不触发 DOM change / saveSettings，更不会重放 PRESET_CHANGED。
  const cmBefore = getConnectionManager();
  const stateBefore = readPluginState();
  const existingBefore = cmBefore ? locateBridgeProfile(cmBefore, stateBefore) : null;
  const targetBefore = existingBefore ? normalizeId(existingBefore.id) : null;
  if (
    cmBefore &&
    existingBefore &&
    targetBefore &&
    normalizeId(cmBefore.selectedProfile) === targetBefore &&
    (!getSelect('connection_profiles') ||
      getSelect('connection_profiles')?.value === targetBefore) &&
    bridgeProfileMatches(existingBefore, binding) &&
    connectionMatchesTarget(readCurrentConnection(), bridgeConnectionTarget(binding))
  ) {
    return {
      ok: true,
      mode: 'connection_manager',
      activeProfileId: targetBefore,
      restoredProfileId: null,
      restoredSecretId: null,
      noop: true,
    };
  }

  const ensured = ensureBridgeConnectionProfile(binding, previousActiveSecretId);
  const cm = getConnectionManager();

  if (!cm || !ensured.profileId) {
    applyBridgeSettings(binding);
    saveSettings();
    return {
      ok: true,
      mode: 'fallback_direct',
      activeProfileId: null,
      restoredProfileId: null,
      restoredSecretId: null,
      reason: cm ? 'bridge_profile_unavailable' : 'connection_manager_unavailable',
    };
  }

  // 只有「新建 / 结构性字段变化 / 运行时连接尚未到位」才强制 ST 重放
  // `applyConnectionProfile()`。仅展示名等非结构元数据变化时保持已选目标，
  // 避免无意义地再次执行 `/preset` 并弹出 regex 提示。
  const runtimeReady = connectionMatchesTarget(
    readCurrentConnection(),
    bridgeConnectionTarget(binding),
  );
  await selectConnectionProfile(
    ensured.profileId,
    ensured.created || ensured.structuralUpdated === true || !runtimeReady,
  );

  // 无论 ST 的 Profile 是否完整应用，都做一次幂等校正（含清空旧反代）。
  applyBridgeSettings(binding);
  saveSettings();

  return {
    ok: true,
    mode: 'connection_manager',
    activeProfileId: normalizeId(cm.selectedProfile) ?? ensured.profileId,
    restoredProfileId: null,
    restoredSecretId: null,
  };
}

interface ExpectedConnection {
  mainApi?: string;
  chatCompletionSource?: string;
  customUrl?: string;
  customModel?: string;
  reverseProxy?: string;
  streamOpenai?: boolean;
}

function profileExcludes(profile: Record<string, any>, field: string): boolean {
  return Array.isArray(profile.exclude)
    ? profile.exclude.map((value: unknown) => String(value)).includes(field)
    : false;
}

/**
 * 计算“还原完成后”的目标连接字段（用于入口级 no-op 判定）。
 *
 * `undefined` 表示该字段无法可靠推断，跳过比较（宁可执行一次真实还原，
 * 也不把未还原的连接误判成已还原）。
 * 非 `None` 的 proxy preset 需要读取预设 URL，无法从连接字段直接推断，
 * 此时返回 `null` 让调用方走正常还原流程。
 */
function expectedRestoredConnection(
  target: RestoreTarget | null,
  snapshot: ProfileSnapshot | null,
): ExpectedConnection | null {
  if (!target) {
    if (!snapshot) return null;
    return {
      mainApi: snapshot.mainApi,
      chatCompletionSource: snapshot.chatCompletionSource,
      customUrl: snapshot.customUrl,
      customModel: snapshot.customModel,
      reverseProxy: snapshot.reverseProxy,
      streamOpenai: snapshot.streamOpenai,
    };
  }

  const profile = target.profile;
  const expected: ExpectedConnection = {};
  const apiExcluded =
    profileExcludes(profile, 'api') ||
    typeof profile.api !== 'string' ||
    profile.api.length === 0;
  if (apiExcluded) {
    if (snapshot) {
      expected.chatCompletionSource = snapshot.chatCompletionSource;
      expected.mainApi = snapshot.mainApi;
      expected.streamOpenai = snapshot.streamOpenai;
    }
  } else {
    // CC Profile 的 `/api` 命令统一落在 openai 主 API；TC 落在 textgen。
    expected.mainApi = target.profile.mode === 'tc' ? 'textgenerationwebui' : 'openai';
    expected.chatCompletionSource = String(profile.api);
  }

  const hasUrl = !profileExcludes(profile, 'api-url') && typeof profile['api-url'] === 'string' && profile['api-url'].length > 0;
  if (hasUrl) {
    expected.customUrl = String(profile['api-url']);
  } else if (snapshot) {
    expected.customUrl = snapshot.customUrl;
  }

  const hasModel = !profileExcludes(profile, 'model') && typeof profile.model === 'string' && profile.model.length > 0;
  if (hasModel) {
    expected.customModel = String(profile.model);
  } else if (snapshot) {
    expected.customModel = snapshot.customModel;
  }

  if (profileExcludes(profile, 'proxy') || typeof profile.proxy !== 'string' || !profile.proxy) {
    if (snapshot) expected.reverseProxy = snapshot.reverseProxy;
  } else if (profile.proxy === 'None') {
    expected.reverseProxy = '';
  } else {
    // 非 None 的自定义代理 preset 无法从连接字段反推 URL。
    return null;
  }

  return expected;
}

function connectionMatchesExpected(
  current: CurrentConnection,
  expected: ExpectedConnection,
): boolean {
  if (expected.mainApi !== undefined && current.mainApi !== expected.mainApi) {
    return false;
  }
  if (
    expected.chatCompletionSource !== undefined &&
    current.chatCompletionSource !== expected.chatCompletionSource
  ) {
    return false;
  }
  if (
    expected.customUrl !== undefined &&
    normalizeBridgeUrl(current.customUrl) !== normalizeBridgeUrl(expected.customUrl)
  ) {
    return false;
  }
  if (
    expected.customModel !== undefined &&
    current.customModel !== expected.customModel
  ) {
    return false;
  }
  if (
    expected.reverseProxy !== undefined &&
    !proxyValuesEqual(current.reverseProxy, expected.reverseProxy)
  ) {
    return false;
  }
  if (
    expected.streamOpenai !== undefined &&
    current.streamOpenai !== expected.streamOpenai
  ) {
    return false;
  }
  return true;
}

/**
 * 切回用户原连接配置。
 *
 * 优先 `previousProfileId`，其次一次性备份 Profile；对部分字段型 Profile
 * 会用接入前快照补回 `custom_url` / `custom_model` / `reverse_proxy` 等字段。
 */
export async function restoreUserConnectionProfile(options?: {
  removeBridgeProfile?: boolean;
}): Promise<SwitchProfileResult> {
  const state = ensurePluginState();
  const cm = getConnectionManager();
  const locatedBridge = cm ? locateBridgeProfile(cm, state) : null;
  const bridgeProfileId =
    (locatedBridge && normalizeId(locatedBridge.id)) ||
    normalizeId(state.bridgeProfileId);

  const target = resolveRestoreTarget(cm, state, bridgeProfileId);
  const snapshot = state.previousLooseConnection ?? null;
  const expected = expectedRestoredConnection(target, snapshot);
  const current = readCurrentConnection();

  // 入口级严格幂等（零副作用快路径）：已经还原到位时不重复选 Profile、
  // 不写连接字段、不 saveSettings，避免再次触发 ST 的 MAIN_API_CHANGED /
  // PRESET_CHANGED（regex 扩展会因此弹 toast）。
  if (options?.removeBridgeProfile !== true && expected) {
    if (cm && target) {
      const select = getSelect('connection_profiles');
      if (
        normalizeId(cm.selectedProfile) === target.id &&
        (!select || select.value === target.id) &&
        connectionMatchesExpected(current, expected)
      ) {
        return {
          ok: true,
          mode: 'connection_manager',
          activeProfileId: target.id,
          restoredProfileId: target.id,
          restoredSecretId:
            typeof target.profile['secret-id'] === 'string' && target.profile['secret-id']
              ? target.profile['secret-id']
              : (snapshot?.activeSecretId ?? null),
          noop: true,
        };
      }
    } else if (snapshot) {
      const select = getSelect('connection_profiles');
      if (
        !normalizeId(cm?.selectedProfile) &&
        (!select || !select.value) &&
        connectionMatchesExpected(current, expected)
      ) {
        return {
          ok: true,
          mode: 'fallback_direct',
          activeProfileId: null,
          restoredProfileId: null,
          restoredSecretId: snapshot.activeSecretId ?? null,
          noop: true,
        };
      }
    }
  }

  let restoredProfileId: string | null = null;
  let restoredSecretId: string | null = null;
  let restoredLoose = false;
  let mode: SwitchProfileResult['mode'] = 'fallback_direct';

  if (cm && target) {
    restoredProfileId = target.id;
    restoredSecretId =
      typeof target.profile['secret-id'] === 'string' && target.profile['secret-id']
        ? target.profile['secret-id']
        : (snapshot?.activeSecretId ?? null);

    // 非 None proxy 的目标字段无法从连接字段反推，必须让 ST 真正应用一次
    // profile 的 `/proxy` 命令；其余情况保持已选目标时零 change。
    await selectConnectionProfile(target.id, expected === null);
    restoredLoose = applyLooseFallbackForTarget(target.profile, snapshot);
    mode = 'connection_manager';
  } else if (snapshot) {
    writeConnectionSnapshot(snapshot);
    restoredSecretId = snapshot.activeSecretId ?? null;
    restoredLoose = true;

    if (cm) {
      const currentSelected = normalizeId(cm.selectedProfile);
      if (bridgeProfileId && currentSelected === bridgeProfileId) {
        cm.selectedProfile = null;
      }
      const select = getSelect('connection_profiles');
      if (select && bridgeProfileId && select.value === bridgeProfileId) {
        select.value = '';
      }
    }
  }

  let removed = false;
  if (options?.removeBridgeProfile === true && cm) {
    removed = removeBridgeProfile(cm, state, bridgeProfileId);
  }

  saveSettings();

  const ok = restoredProfileId !== null || restoredLoose || removed;
  const result: SwitchProfileResult = {
    ok,
    mode,
    activeProfileId: normalizeId(cm?.selectedProfile),
    restoredProfileId,
    restoredSecretId,
  };
  if (!ok) {
    result.reason = 'no_restorable_connection';
  }
  return result;
}

/** 查询当前 Connection Profile 状态（只读）。 */
export function getBridgeProfileStatus(): BridgeProfileStatus {
  const state = readPluginState();
  const cm = getConnectionManager();
  const located = cm ? locateBridgeProfile(cm, state) : null;
  const bridgeProfileId = located
    ? normalizeId(located.id)
    : cm
      ? null
      : normalizeId(state.bridgeProfileId);

  const target = resolveRestoreTarget(cm, state, bridgeProfileId);

  return {
    hasConnectionManager: cm !== null,
    bridgeProfileId,
    isBridgeProfileActive:
      !!bridgeProfileId &&
      !!cm &&
      normalizeId(cm.selectedProfile) === bridgeProfileId,
    previousProfileId: target?.id ?? normalizeId(state.previousProfileId),
    previousProfileName: target?.name ?? null,
    canRestore: !!(target || state.previousLooseConnection),
  };
}
