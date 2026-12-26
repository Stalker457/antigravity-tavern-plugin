import {
  BRIDGE_MODEL_ID, ExternalBridgeError, LEGACY_BRIDGE_MODEL_ID, isBridgeModelId,
  isExactExternalBridgeV1Url, isValidBridgeSecretToken, withDeadline,
} from './external-client';

export const SECRET_KEY_CUSTOM = 'api_key_custom';
export const BRIDGE_PROFILE_NAME = 'AGY Tavern Bridge';

const PROFILE_FIELDS = ['id', 'agyBridgeManaged', 'name', 'mode', 'api', 'custom-api-format',
  'api-url', 'model', 'proxy', 'exclude', 'secret-id'] as const;

const BRIDGE_PROFILE_EXCLUDE_FIELDS = [
  'preset',
  'context',
  'instruct',
  'sysprompt',
  'reasoning-template',
  'start-reply-with',
  'stop-strings',
  'prompt-post-processing',
] as const;

function createBridgeProfileId(): string {
  const randomUuid = (globalThis.crypto as { randomUUID?: () => string } | undefined)?.randomUUID;
  if (typeof randomUuid === 'function') return randomUuid.call(globalThis.crypto);
  return 'agy-tt-bridge-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
type Settings = Record<string, unknown>;
const record = (v: unknown): v is Settings => !!v && typeof v === 'object' && !Array.isArray(v);
export const cloneJson = <T>(v: T): T => v === undefined ? v : JSON.parse(JSON.stringify(v));

export type CustomAdditionalParamsSourceKey = 'custom' | 'custom_openai_responses' |
  'custom_claude_messages' | 'custom_gemini_generate_content' | 'custom_gemini_interactions';

export function resolveCustomAdditionalParamsSourceKey(format: unknown): CustomAdditionalParamsSourceKey {
  switch (format) {
    case 'openai_responses': return 'custom_openai_responses';
    case 'claude_messages': return 'custom_claude_messages';
    case 'gemini_generate_content': return 'custom_gemini_generate_content';
    case 'gemini_interactions': return 'custom_gemini_interactions';
    default: return 'custom';
  }
}

export interface TtHostContext {
  eventSource: unknown;
  eventTypes?: Record<string, string>;
  getRequestHeaders: () => HeadersInit;
  saveSettingsDebounced: () => unknown;
  mainApi: string;
  chatCompletionSettings: Settings;
  extensionSettings: Settings;
}
interface ScriptModule {
  main_api: string;
  online_status?: string;
  getRequestHeaders: () => HeadersInit;
  isGenerating(): boolean;
  withConnectionValidationSuspended<T>(reason: string, callback: () => T | Promise<T>): Promise<T>;
  changeMainAPI(api: string): void;
  saveSettings(): Promise<boolean>;
  setOnlineStatus(value: string): void;
}
interface SecretsModule {
  secret_state?: Settings;
  readSecretState(): Promise<void>;
  writeSecret(key: string, value: string, label: string): Promise<unknown>;
  rotateSecret(key: string, id: string): Promise<unknown>;
  deleteSecret(key: string, id: string): Promise<unknown>;
}
export interface CustomSecretMeta { id: string; label: string; active: boolean }
export interface HostOptions {
  moduleLoader?: (modulePath: string) => Promise<unknown>;
  verifyOpenAI?: boolean;
  documentLike?: { querySelector(selector: string): unknown };
  fetchImpl?: typeof fetch;
}

export interface OwnedField<T> { existed: boolean; original: T; applied: T }
type Group = Record<string, OwnedField<unknown>>;
export interface OriginalHostSnapshot {
  sourceKey: CustomAdditionalParamsSourceKey;
  main_api: OwnedField<string>;
  api: Group;
  endpoint: Group;
  bridgeProfile?: Settings | null;
  managerExisted: boolean;
  manager: Group;
  activeSecret: OwnedField<string | null>;
  paramsExisted: boolean;
  params: Group;
  legacy: Group;
}

export interface CurrentRouteDiagnostic {
  mainApi: string;
  chatCompletionSource: string;
  customApiFormat: string;
  customUrl: string;
  customModel: string;
  activeSecretId: string | null;
  activeSecretCount: number;
  selectedProfile?: unknown;
  selectedItem?: unknown;
  matchesTarget: boolean;
}

function capture(target: Settings, values: Settings): Group {
  return Object.fromEntries(Object.entries(values).map(([key, applied]) => [key, {
    existed: Object.hasOwn(target, key), original: cloneJson(target[key]), applied,
  }]));
}
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  return record(a) && record(b) && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(k => Object.hasOwn(b, k) && equal(a[k], b[k]));
}
function matches(target: Settings, fields: Group) {
  return Object.entries(fields).every(([k, field]) => equal(target[k], field.applied));
}
function matchesEndpoint(target: Settings, endpoint: Group) {
  return Object.entries(endpoint).every(([k, field]) => {
    if (k === 'custom_model' && isBridgeModelId(target[k]) && isBridgeModelId(field.applied)) {
      return true;
    }
    return equal(target[k], field.applied);
  });
}
function assign(target: Settings, fields: Group, restore = false) {
  for (const [key, field] of Object.entries(fields)) {
    if (restore && !field.existed) delete target[key];
    else target[key] = cloneJson(restore ? field.original : field.applied);
  }
}

export type ProbeResult = { ok: true; models: Settings[] } | { ok: false; reason:
  'cancelled' | 'bypassed' | 'timeout' | 'http_error' | 'api_error' | 'model_missing' |
  'invalid_json' | 'network_error'; detail?: string };

const importHostModule = (modulePath: string) => import(modulePath);
export async function createTtHostAdapter(ctx: TtHostContext, options: HostOptions = {}): Promise<
  { ok: true; adapter: TtHostAdapter } | { ok: false; reason: string }> {
  const load = options.moduleLoader ?? importHostModule;
  try {
    const script = await load('/script.js');
    const secrets = await load('/scripts/secrets.js');
    const openai = options.verifyOpenAI ? await load('/scripts/openai.js') : {};
    if (!record(script) || !record(secrets) || !record(openai) || !record(ctx.extensionSettings) ||
        !record(ctx.chatCompletionSettings) || !ctx.eventSource || script.eventSource !== ctx.eventSource ||
        script.getRequestHeaders !== ctx.getRequestHeaders || script.saveSettingsDebounced !== ctx.saveSettingsDebounced ||
        typeof script.main_api !== 'string' || script.main_api !== ctx.mainApi ||
        ('oai_settings' in openai && openai.oai_settings !== ctx.chatCompletionSettings)) {
      return { ok: false, reason: 'singleton_mismatch' };
    }
    if (['getRequestHeaders', 'saveSettingsDebounced', 'withConnectionValidationSuspended',
      'changeMainAPI', 'saveSettings', 'setOnlineStatus', 'isGenerating'].some(k => typeof script[k] !== 'function') ||
      ['readSecretState', 'writeSecret', 'rotateSecret', 'deleteSecret'].some(k => typeof secrets[k] !== 'function')) {
      return { ok: false, reason: 'missing_host_method' };
    }
    if (!('secret_state' in secrets)) {
      await (secrets as unknown as SecretsModule).readSecretState();
      if (!record(secrets.secret_state)) return { ok: false, reason: 'missing_secret_state' };
    }
    return { ok: true, adapter: new HostAdapter(ctx, script as unknown as ScriptModule,
      secrets as unknown as SecretsModule, options) };
  } catch { return { ok: false, reason: 'host_unavailable' }; }
}

// Only the checked factory can construct this adapter.
export type TtHostAdapter = HostAdapter;
class HostAdapter {
  private ctx: TtHostContext;
  private script: ScriptModule;
  private secrets: SecretsModule;
  private options: HostOptions;

  constructor(ctx: TtHostContext, script: ScriptModule, secrets: SecretsModule, options: HostOptions) {
    this.ctx = ctx;
    this.script = script;
    this.secrets = secrets;
    this.options = options;
  }

  get extensionSettings() { return this.ctx.extensionSettings; }
  private get settings() { return this.ctx.chatCompletionSettings; }
  isGenerating() { return this.script.isGenerating(); }
  withConnectionValidationSuspended<T>(reason: string, callback: () => Promise<T> | T): Promise<T> {
    return this.script.withConnectionValidationSuspended(reason, callback);
  }
  async saveSettings() { return (await this.script.saveSettings()) === true; }
  getOnlineStatus(): string | null {
    if (typeof this.script.online_status === 'string') {
      return this.script.online_status;
    }
    const ctxStatus = (this.ctx as { onlineStatus?: unknown }).onlineStatus;
    if (typeof ctxStatus === 'string') {
      return ctxStatus;
    }
    const doc = this.options.documentLike ?? globalThis.document;
    if (doc && typeof doc.querySelector === 'function') {
      try {
        const indicator = doc.querySelector('.online_status_indicator') as
          | { classList?: { contains?: (cls: string) => boolean } }
          | null;
        if (indicator) {
          const ok = typeof indicator.classList?.contains === 'function'
            ? indicator.classList.contains('success')
            : Boolean(doc.querySelector('.online_status_indicator.success'));
          return ok ? BRIDGE_MODEL_ID : 'no_connection';
        }
      } catch {
        /* Ignore DOM lookup errors in minimal fake hosts. */
      }
    }
    return null;
  }
  setOnlineStatus(value: string) { this.script.setOnlineStatus(value); }
  changeMainAPI(api: string) {
    this.script.changeMainAPI(api);
    this.syncControls();
  }
  private snapshotBridgeProfile(manager: unknown, url: string): Settings | null {
    const profile = this.findBridgeProfile(manager, url);
    if (!profile) return null;
    const snapshot: Settings = {};
    for (const key of PROFILE_FIELDS) {
      if (Object.hasOwn(profile, key)) snapshot[key] = cloneJson(profile[key]);
    }
    return snapshot;
  }

  private findBridgeProfile(manager: unknown, target?: string): Settings | null {
    if (!record(manager) || !Array.isArray(manager.profiles)) return null;
    const store = this.extensionSettings['agy-tavern-bridge-tt'];
    const binding = record(store) && record(store.binding) ? store.binding : {};
    const profiles = manager.profiles.filter((p): p is Settings =>
      record(p) && typeof p.id === 'string' && !!p.id);
    const owned = profiles.find(p => p.id === binding.bridgeProfileId)
      ?? profiles.find(p => p.agyBridgeManaged === true);
    if (owned) return owned;
    const urls = record(store) && Array.isArray(store.nodes)
      ? store.nodes.filter(record).map(n => n.v1Url) : [];
    urls.push(target, binding.targetV1Url);
    return profiles.find(p => p.name === BRIDGE_PROFILE_NAME && p.api === 'custom' &&
      isBridgeModelId(p.model) && urls.some(url => typeof url === 'string' &&
        url.endsWith('/tt/v1') && isExactExternalBridgeV1Url(p['api-url'], url))) ?? null;
  }

  getBridgeProfileId(): string | null {
    const profile = this.findBridgeProfile(this.extensionSettings.connectionManager);
    return profile ? String(profile.id) : null;
  }

  restoreBridgeProfile(snapshot: OriginalHostSnapshot): void {
    const saved = snapshot.bridgeProfile;
    if (saved === undefined) return;
    if (!saved) { this.removeBridgeProfile(); return; }
    const manager = this.extensionSettings.connectionManager;
    if (!record(manager) || !Array.isArray(manager.profiles)) return;
    const index = manager.profiles.findIndex(p => record(p) && p.id === saved.id);
    const profile = index < 0 ? {} : manager.profiles[index];
    for (const key of PROFILE_FIELDS) {
      if (Object.hasOwn(saved, key)) profile[key] = cloneJson(saved[key]);
      else delete profile[key];
    }
    if (index < 0) manager.profiles.push(profile);
    this.syncControls();
  }

  private syncProfileOption(
    doc: { querySelector(selector: string): unknown; createElement?: (tag: string) => unknown },
    selectEl: Settings,
    profileId: string | null,
    removedId?: string | null,
  ) {
    if (typeof selectEl.querySelector !== 'function' && typeof selectEl.querySelectorAll !== 'function') return;
    const options: Settings[] = [];
    try {
      const raw = typeof selectEl.querySelectorAll === 'function'
        ? Array.from((selectEl.querySelectorAll as (s: string) => ArrayLike<unknown>)('option'))
        : [];
      for (const item of raw) {
        if (record(item)) options.push(item);
      }
    } catch {
      return;
    }
    const existingById = profileId ? options.find(opt => opt.value === profileId) : undefined;
    const staleOptions = options.filter(opt => removedId && opt.value === removedId);
    for (const stale of staleOptions) {
      if (typeof stale.remove === 'function') {
        try { (stale.remove as () => void)(); } catch { /* Ignore option cleanup failure. */ }
      }
    }
    if (profileId) {
      if (existingById) {
        existingById.textContent = BRIDGE_PROFILE_NAME;
      } else if (typeof doc.createElement === 'function' && typeof selectEl.appendChild === 'function') {
        try {
          const opt = doc.createElement('option');
          if (record(opt)) {
            opt.value = profileId;
            opt.textContent = BRIDGE_PROFILE_NAME;
            (selectEl.appendChild as (child: unknown) => void)(opt);
          }
        } catch { /* Best-effort DOM option sync. */ }
      }
    }
  }

  private syncControls(removedId?: string | null) {
    const doc = this.options.documentLike ?? globalThis.document;
    if (!doc) return;
    const manager = this.extensionSettings.connectionManager;
    const bridgeProfile = this.findBridgeProfile(manager);
    const bridgeId = bridgeProfile && typeof bridgeProfile.id === 'string' ? bridgeProfile.id : null;
    const selectedProfile = record(manager) && typeof manager.selectedProfile === 'string'
      ? manager.selectedProfile : '';
    const profileSelect = doc.querySelector('#connection_profiles');
    if (record(profileSelect) && 'value' in profileSelect) {
      if (record(manager) && Array.isArray(manager.profiles)) {
        this.syncProfileOption(doc, profileSelect, bridgeId, removedId);
      }
      profileSelect.value = selectedProfile;
    }
    for (const [id, value] of Object.entries({
      main_api: this.script.main_api,
      chat_completion_source: this.settings.chat_completion_source,
      custom_api_format: this.settings.custom_api_format,
      openai_custom_api_format: this.settings.custom_api_format,
      custom_api_url_text: this.settings.custom_url,
      custom_model_id: this.settings.custom_model,
    })) {
      const el = doc.querySelector('#' + id);
      if (record(el) && 'value' in el) el.value = value ?? '';
    }
    const modelSelect = doc.querySelector('#model_custom_select');
    if (record(modelSelect) && 'value' in modelSelect) {
      const targetModel = typeof this.settings.custom_model === 'string' ? this.settings.custom_model : '';
      const rawOptions = modelSelect.options && typeof (modelSelect.options as { length?: unknown }).length === 'number'
        ? Array.from(modelSelect.options as ArrayLike<unknown>)
        : typeof modelSelect.querySelectorAll === 'function'
          ? Array.from((modelSelect.querySelectorAll as (s: string) => ArrayLike<unknown>)('option'))
          : [];
      const hasOption = targetModel.length > 0 && rawOptions.some(opt => record(opt) && opt.value === targetModel);
      if (hasOption && modelSelect.value !== targetModel) {
        modelSelect.value = targetModel;
      }
    }
    const baseUrl = typeof this.settings.custom_url === 'string'
      ? this.settings.custom_url.trim().replace(/\/+$/, '') : '';
    for (const previewId of ['custom_api_url_preview', 'custom_endpoint_preview']) {
      const previewEl = doc.querySelector('#' + previewId);
      if (record(previewEl) && 'textContent' in previewEl) {
        previewEl.textContent = baseUrl ? baseUrl + '/chat/completions' : '';
      }
    }
  }

  ensureBridgeProfile(v1Url: string, secretId?: string | null): string | null {
    const manager = this.extensionSettings.connectionManager;
    if (!record(manager) || !Array.isArray(manager.profiles)) return null;
    let profile = this.findBridgeProfile(manager, v1Url);
    if (!profile) {
      profile = { id: createBridgeProfileId() };
      manager.profiles.push(profile);
    }
    profile.agyBridgeManaged = true;
    profile.name = BRIDGE_PROFILE_NAME;
    profile.mode = 'cc';
    profile.api = 'custom';
    profile['custom-api-format'] = 'openai_compat';
    profile['api-url'] = v1Url;
    profile.model = BRIDGE_MODEL_ID;
    profile.proxy = 'None';
    profile.exclude = [...BRIDGE_PROFILE_EXCLUDE_FIELDS];
    if (typeof secretId === 'string' && secretId) {
      profile['secret-id'] = secretId;
    }
    return String(profile.id);
  }

  syncBridgeProfileSecret(v1Url: string, secretId: string | null): void {
    const profileId = this.ensureBridgeProfile(v1Url, secretId);
    if (profileId) {
      const manager = this.extensionSettings.connectionManager;
      if (record(manager) && this.isBridgeManagedSelection(manager)) {
        manager.selectedProfile = profileId;
        manager.selectedItem = { kind: 'profile', id: profileId };
      }
      this.syncControls();
    }
  }

  removeBridgeProfile(): boolean {
    const manager = this.extensionSettings.connectionManager;
    if (!record(manager) || !Array.isArray(manager.profiles)) return false;
    const owned = this.findBridgeProfile(manager);
    if (!owned) return false;
    const index = manager.profiles.indexOf(owned);
    if (index < 0) return false;
    const removed = manager.profiles[index];
    const removedId = record(removed) && typeof removed.id === 'string' ? removed.id : null;
    manager.profiles.splice(index, 1);
    if (removedId && manager.selectedProfile === removedId) {
      manager.selectedProfile = null;
    }
    if (record(manager.selectedItem) && manager.selectedItem.kind === 'profile' && manager.selectedItem.id === removedId) {
      manager.selectedItem = null;
    }
    this.syncControls(removedId);
    return true;
  }

  currentCustomSecrets(): CustomSecretMeta[] {
    const state = this.secrets.secret_state;
    if (!record(state)) throw new Error('Missing secret state');
    const list = state[SECRET_KEY_CUSTOM] ?? [];
    if (!Array.isArray(list)) throw new Error('Invalid secret list');
    return list.map(s => {
      if (!record(s) || typeof s.id !== 'string' || !s.id || typeof s.active !== 'boolean') {
        throw new Error('Invalid secret metadata');
      }
      return { id: s.id, label: typeof s.label === 'string' ? s.label : '', active: s.active };
    });
  }
  async readCustomSecrets() {
    await this.secrets.readSecretState();
    return this.currentCustomSecrets();
  }
  async writeCustomSecret(value: string, label: string, forbiddenValues?: readonly string[]) {
    if (!isValidBridgeSecretToken(value)) throw new Error('Invalid V1 key');
    if (Array.isArray(forbiddenValues) && forbiddenValues.some(v => v === value)) {
      throw new Error('Invalid V1 key');
    }
    await this.secrets.writeSecret(SECRET_KEY_CUSTOM, value, label);
    return this.readCustomSecrets();
  }
  async rotateCustomSecret(id: string) {
    if (!id) throw new Error('Missing secret ID');
    await this.secrets.rotateSecret(SECRET_KEY_CUSTOM, id);
    return this.readCustomSecrets();
  }
  async deleteCustomSecret(id: string) {
    if (!id) throw new Error('Missing secret ID');
    await this.secrets.deleteSecret(SECRET_KEY_CUSTOM, id);
    const after = await this.readCustomSecrets();
    if (after.some(s => s.id === id)) throw new Error('Secret deletion failed');
    return after;
  }

  snapshot(url: string, active: string | null): OriginalHostSnapshot {
    const oai = this.settings;
    const params = oai.additional_parameters_by_source;
    const manager = this.extensionSettings.connectionManager;
    if ((params !== undefined && !record(params)) || (manager !== undefined && !record(manager))) {
      throw new Error('Invalid host settings');
    }
    return {
      sourceKey: resolveCustomAdditionalParamsSourceKey(oai.custom_api_format),
      main_api: { existed: true, original: this.script.main_api, applied: 'openai' },
      api: capture(oai, { chat_completion_source: 'custom', custom_api_format: 'openai_compat' }),
      endpoint: capture(oai, { custom_url: url, custom_model: BRIDGE_MODEL_ID }),
      managerExisted: manager !== undefined,
      bridgeProfile: this.snapshotBridgeProfile(manager, url),
      manager: capture(manager ?? {}, { selectedProfile: null, selectedItem: null }),
      activeSecret: { existed: active !== null, original: active, applied: null },
      paramsExisted: params !== undefined,
      params: capture(params ?? {}, { custom: { include_headers: '', include_body: '', exclude_body: '' } }),
      legacy: capture(oai, { custom_include_headers: '', custom_include_body: '', custom_exclude_body: '' }),
    };
  }

  private emitModelChanged(model: string): void {
    const source = this.ctx.eventSource;
    if (!record(source) || typeof source.emit !== 'function') return;
    const eventName =
      (record(this.ctx.eventTypes) && typeof this.ctx.eventTypes.CHATCOMPLETION_MODEL_CHANGED === 'string'
        ? this.ctx.eventTypes.CHATCOMPLETION_MODEL_CHANGED
        : '') || 'chatcompletion_model_changed';
    try {
      const result = (source.emit as (name: string, ...args: unknown[]) => unknown)(eventName, model);
      if (record(result) && typeof result.catch === 'function') {
        (result.catch as (fn: () => void) => void)(() => {});
      }
    } catch {
      /* Ignore host event bus errors during model notification. */
    }
  }

  private pendingLegacyModelUrl: string | null = null;

  hasPendingLegacyBridgeModelPersist(expectedV1Url: string): boolean {
    return this.pendingLegacyModelUrl === expectedV1Url &&
      !this.isGenerating() && this.ownsConnection(expectedV1Url);
  }

  markLegacyBridgeModelPersisted(expectedV1Url: string): void {
    if (this.pendingLegacyModelUrl === expectedV1Url) this.pendingLegacyModelUrl = null;
  }

  migrateLegacyBridgeModel(expectedV1Url: string): boolean {
    if (this.isGenerating() || !this.ownsConnection(expectedV1Url)) return false;
    const oai = this.settings;
    const manager = this.extensionSettings.connectionManager;
    const profile = this.findBridgeProfile(manager, expectedV1Url);
    let modelChanged = false;
    let profileChanged = false;
    if (oai.custom_model === LEGACY_BRIDGE_MODEL_ID) {
      oai.custom_model = BRIDGE_MODEL_ID;
      modelChanged = true;
    }
    if (profile && profile.model === LEGACY_BRIDGE_MODEL_ID) {
      profile.model = BRIDGE_MODEL_ID;
      profileChanged = true;
    }
    if (!modelChanged && !profileChanged) return false;
    this.pendingLegacyModelUrl = expectedV1Url;
    this.syncControls();
    if (modelChanged) {
      this.emitModelChanged(BRIDGE_MODEL_ID);
    }
    return true;
  }

  applyConnection(s: OriginalHostSnapshot) {
    const oai = this.settings;
    const prevModel = oai.custom_model;
    const manager = this.extensionSettings.connectionManager;
    const targetUrl = s.endpoint.custom_url?.applied;
    const targetSecret = s.activeSecret?.applied;
    if (record(manager)) {
      assign(manager, s.manager);
      const bridgeProfileId = typeof targetUrl === 'string'
        ? this.ensureBridgeProfile(targetUrl, typeof targetSecret === 'string' ? targetSecret : null)
        : null;
      if (bridgeProfileId) {
        manager.selectedProfile = bridgeProfileId;
        manager.selectedItem = { kind: 'profile', id: bridgeProfileId };
      } else {
        manager.selectedProfile = null;
        manager.selectedItem = null;
      }
    }
    assign((oai.additional_parameters_by_source ??= {}) as Settings, s.params);
    assign(oai, s.legacy);
    assign(oai, s.api);
    assign(oai, s.endpoint);
    this.changeMainAPI(s.main_api.applied);
    if (typeof oai.custom_model === 'string' && oai.custom_model !== prevModel) {
      this.emitModelChanged(oai.custom_model);
    }
  }

  private isBridgeManagedSelection(manager: unknown): boolean {
    if (!record(manager)) return true;
    const selectedProfile = manager.selectedProfile;
    const selectedItem = manager.selectedItem;
    const hasValue = (value: unknown) => value !== null && value !== undefined && value !== '';
    if (!hasValue(selectedProfile) && !hasValue(selectedItem)) return true;
    const bridge = this.findBridgeProfile(manager);
    if (!bridge || typeof bridge.id !== 'string') return false;
    const profileMatches = selectedProfile === bridge.id;
    const itemMatches = !hasValue(selectedItem) ||
      (record(selectedItem) && selectedItem.kind === 'profile' && selectedItem.id === bridge.id);
    return profileMatches && itemMatches;
  }

  private hasSelectedConnectionProfileOrItem(): boolean {
    return !this.isBridgeManagedSelection(this.extensionSettings.connectionManager);
  }

  readCurrentRoute(expectedV1Url: string | null, expectedSecretId: string | null): CurrentRouteDiagnostic {
    const oai = this.settings;
    const mainApi = this.script.main_api;
    const chatCompletionSource = typeof oai.chat_completion_source === 'string' ? oai.chat_completion_source : '';
    const customApiFormat = typeof oai.custom_api_format === 'string' ? oai.custom_api_format : '';
    const customUrl = typeof oai.custom_url === 'string' ? oai.custom_url : '';
    const customModel = typeof oai.custom_model === 'string' ? oai.custom_model : '';
    const manager = this.extensionSettings.connectionManager;
    const managerRecord = record(manager) ? manager : null;
    const selectedProfile = managerRecord ? managerRecord.selectedProfile : null;
    const selectedItem = managerRecord ? managerRecord.selectedItem : null;
    let activeSecretId: string | null = null;
    let activeSecretCount = 0;
    try {
      const activeSecrets = this.currentCustomSecrets().filter(s => s.active);
      activeSecretCount = activeSecrets.length;
      if (activeSecrets.length === 1) activeSecretId = activeSecrets[0]!.id;
    } catch {
      activeSecretId = null;
      activeSecretCount = 0;
    }
    const routeMatches = !this.hasSelectedConnectionProfileOrItem() &&
      typeof expectedV1Url === 'string' && expectedV1Url.length > 0 &&
      mainApi === 'openai' && chatCompletionSource === 'custom' &&
      customApiFormat === 'openai_compat' && isBridgeModelId(customModel) &&
      isExactExternalBridgeV1Url(customUrl, expectedV1Url);
    const secretMatches = expectedSecretId === null ||
      (activeSecretCount === 1 && activeSecretId === expectedSecretId);
    return {
      mainApi,
      chatCompletionSource,
      customApiFormat,
      customUrl,
      customModel,
      activeSecretId,
      activeSecretCount,
      selectedProfile,
      selectedItem,
      matchesTarget: routeMatches && secretMatches,
    };
  }

  ownsConnection(expectedV1Url: string) {
    const oai = this.settings;
    return !this.hasSelectedConnectionProfileOrItem() &&
      this.script.main_api === 'openai' && oai.chat_completion_source === 'custom' &&
      oai.custom_api_format === 'openai_compat' && isBridgeModelId(oai.custom_model) &&
      typeof expectedV1Url === 'string' && isExactExternalBridgeV1Url(oai.custom_url, expectedV1Url);
  }

  restoreConnection(s: OriginalHostSnapshot) {
    const oai = this.settings;
    const manager = this.extensionSettings.connectionManager;
    const params = oai.additional_parameters_by_source;
    const expectedUrlField = s.endpoint.custom_url;
    const expectedUrl = expectedUrlField?.applied;
    const routeMatches = !this.hasSelectedConnectionProfileOrItem() &&
      typeof expectedUrl === 'string' &&
      this.script.main_api === s.main_api.applied &&
      matches(oai, s.api) &&
      matchesEndpoint(oai, s.endpoint) &&
      isExactExternalBridgeV1Url(oai.custom_url, expectedUrl);
    // Whole-route protection (P0-5): never restore API/main_api/params when the user
    // has already switched the endpoint (e.g. DeepSeek with the same openai_compat format).
    if (!routeMatches) {
      this.syncControls();
      return;
    }
    assign(oai, s.endpoint, true);
    // Never reintroduce third-party headers if the endpoint/model group was taken over.
    if (record(params) && matches(params, s.params) && matches(oai, s.legacy)) {
      assign(params, s.params, true);
      if (!s.paramsExisted && !Object.keys(params).length) delete oai.additional_parameters_by_source;
      assign(oai, s.legacy, true);
    }
    if (s.managerExisted && record(manager) &&
        (matches(manager, s.manager) || this.isBridgeManagedSelection(manager))) {
      assign(manager, s.manager, true);
    }
    assign(oai, s.api, true);
    this.changeMainAPI(s.main_api.original);
  }

  async probeChatCompletionsStatus({ customUrl, expectedV1Url, secretId, timeoutMs = 120_000, signal }: {
    customUrl: string; expectedV1Url: string; secretId: string; timeoutMs?: number; signal?: AbortSignal;
  }): Promise<ProbeResult> {
    if (typeof secretId !== 'string' || !secretId || !isExactExternalBridgeV1Url(customUrl, expectedV1Url)) {
      return { ok: false, reason: 'api_error' };
    }
    try {
      return await withDeadline<ProbeResult>(timeoutMs, signal, async inner => {
        const res = await (this.options.fetchImpl ?? globalThis.fetch)('/api/backends/chat-completions/status', {
          method: 'POST', headers: this.script.getRequestHeaders(), signal: inner,
          body: JSON.stringify({ chat_completion_source: 'custom', custom_api_format: 'openai_compat',
            custom_url: customUrl, secret_id: secretId, reverse_proxy: '', proxy_password: '', bypass_status_check: false }),
        });
        if (res.ok !== true) return { ok: false, reason: 'http_error', detail: String(res.status) };
        const data: unknown = await res.json().catch(() => null);
        if (!record(data)) return { ok: false, reason: 'invalid_json' };
        if (data.cancelled === true) return { ok: false, reason: 'cancelled' };
        if (data.bypass === true) return { ok: false, reason: 'bypassed' };
        if (data.error) return { ok: false, reason: 'api_error' };
        const models = Array.isArray(data.data) ? data.data.filter(record) : [];
        return models.some(m => isBridgeModelId(m.id))
          ? { ok: true, models } : { ok: false, reason: 'model_missing' };
      });
    } catch (error) {
      if (error instanceof ExternalBridgeError && error.kind === 'timeout') return { ok: false, reason: 'timeout' };
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: 'network_error' };
    }
  }
}
