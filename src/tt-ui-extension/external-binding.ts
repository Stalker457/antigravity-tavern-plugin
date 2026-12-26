import { classifyEndpointSecurity } from '../shared/remote-node-protocol';
import {
  BRIDGE_MODEL_ID, BRIDGE_V1_PATH, ExternalBridgeError, TtNodeClient, buildNodeV1Url,
  clearLegacyRememberedAuth, deleteNodeToken, isBridgeModelId, isValidBridgeSecretToken, isValidTtClientIdToken,
  normalizeNodeEndpoint, readNodeToken, validateStoredNodeToken, writeNodeToken, type NodePairingInput, type StorageLike,
  type StoredNodeToken,
} from './external-client';
import {
  cloneJson, type CurrentRouteDiagnostic, type CustomSecretMeta, type OriginalHostSnapshot,
  type TtHostAdapter,
} from './tt-host-adapter';

export type { OriginalHostSnapshot } from './tt-host-adapter';

export const EXTENSION_KEY = 'agy-tavern-bridge-tt';
export const SCHEMA_VERSION = 2 as const;
export const LEGACY_SCHEMA_VERSION = 1 as const;
export const BRIDGE_SECRET_LABEL_PREFIX = 'AGY Node Bridge · ';
export const LEGACY_BRIDGE_SECRET_LABEL_PREFIX = 'AGY Standalone Bridge · ';

export type BindingStage = 'UNBOUND' | 'PREPARED' | 'SECRET_STAGED' | 'AWAITING_APPROVAL' |
  'COMMITTING' | 'BOUND' | 'ROLLING_BACK' | 'RECOVERY_REQUIRED';
export type BindingOperation =
  | 'activate' | 'switch' | 'reattach' | 'update_credentials' | 'delete' | 'migrate';

export interface PreviousBinding {
  nodeId: string;
  v1Url: string;
  bridgeSecretId: string;
  instanceId: string;
}

export interface BindingRecord {
  bridgeProfileId?: string;
  schemaVersion: 2;
  txId: string;
  opSeq: number;
  stage: BindingStage;
  operation?: BindingOperation;
  targetNodeId: string | null;
  targetV1Url: string | null;
  originalSnapshot: OriginalHostSnapshot | null;
  operationSnapshot: OriginalHostSnapshot | null;
  previousBinding: PreviousBinding | null;
  bridgeSecretId: string | null;
  stagedSecretId: string | null;
  pendingDeleteSecretId: string | null;
  prevSecretIdsBefore: string[];
  recoveryReason?: string;
  recoveryMode?: 'cleanup_only';
  instanceId?: string | null;
}

export interface TtNodeRecord {
  id: string;
  name: string;
  note?: string;
  endpoint: string;
  v1Url: string;
  instanceId: string;
  bridgeSecretId: string;
  hasCaPem?: boolean;
  allowInsecurePublicHttp?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TtExtensionStoreV2 {
  schemaVersion: 2;
  nodes: TtNodeRecord[];
  activeNodeId: string | null;
  binding: BindingRecord;
}

/** Legacy Wave 2A journal kept on disk until migrated to schemaVersion 2. */
interface LegacyBindingRecordV1 {
  schemaVersion: 1;
  txId: string;
  opSeq: number;
  stage: BindingStage;
  originalSnapshot: OriginalHostSnapshot | null;
  previousBinding: { port: number; bridgeSecretId: string; instanceId: string | null } | null;
  targetPort: number | null;
  bridgeSecretId: string | null;
  stagedSecretId: string | null;
  pendingDeleteSecretId: string | null;
  prevSecretIdsBefore: string[];
  recoveryReason?: string;
  instanceId?: string | null;
}

export type StartupStatus =
  | 'unbound' | 'ready' | 'external_api' | 'unsupported_schema' | 'recovery_required' |
  'node_offline' | 'legacy_node' | 'token_missing' | 'token_invalid' | 'instance_mismatch' |
  'acp_auth_required' | 'legacy_token';

export interface ReconcileResult {
  status: StartupStatus;
  activeNodeId?: string | null;
}

export interface BindingOptions {
  storage?: StorageLike;
  clientId?: string;
  fetchImpl?: typeof fetch;
  onUnauthorized?: (endpoint: string) => void;
  defaultTimeoutMs?: number;
}

export interface PairResultLike {
  uiToken: string;
  clientId?: string;
  v1ApiKey: string;
  instanceId: string;
  ok?: boolean;
  protocolVersion?: number;
  pluginVersion?: string;
  agyVersion?: string;
  v1Path?: string;
  bridgeModel?: string;
}

export interface AddAndActivateNodeInput {
  pairing: NodePairingInput;
  pairResult: PairResultLike;
  note?: string;
  allowInsecurePublicHttp?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface UpdateNodeMetadataInput {
  name?: string;
  note?: string;
}

export interface UpdateNodeMetadataResult {
  store: TtExtensionStoreV2;
  node: TtNodeRecord;
}

export interface NodeOperationOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AddAndActivateResult {
  store: TtExtensionStoreV2;
  record: BindingRecord;
  node: TtNodeRecord;
  owned: boolean;
  tokenStored: boolean;
  tokenError?: string;
}

export interface SwitchNodeResult {
  store: TtExtensionStoreV2;
  record: BindingRecord;
  node: TtNodeRecord;
  owned: boolean;
}

export interface DeleteNodeResult {
  store: TtExtensionStoreV2;
  record: BindingRecord;
  deletedNodeId: string;
  activeNodeId: string | null;
  tokenRemoved: boolean;
}

export type BindingErrorCode =
  | 'INSTANCE_CONFLICT' | 'SECRET_MISSING' | 'RECOVERY_REQUIRED' | 'MIGRATION_REQUIRED' |
  'UNSUPPORTED_SCHEMA' | 'PUBLIC_HTTP_CONFIRM_REQUIRED' | 'INVALID_PAIRING' |
  'INVALID_PAIRING_RESPONSE' | 'INVALID_ENDPOINT' |
  'NODE_NOT_FOUND' | 'ACTIVE_NODE_MISSING' | 'TOKEN_MISSING' | 'INSTANCE_MISMATCH' |
  'OPERATION_BUSY' | 'GENERATION_IN_PROGRESS' | 'ROUTE_CHANGED';

export class TtBindingError extends Error {
  readonly code: BindingErrorCode;

  constructor(code: BindingErrorCode, message: string = code) {
    super(message.includes(code) ? message : `${code}: ${message}`);
    this.name = 'TtBindingError';
    this.code = code;
  }
}

interface NormalizedPairing {
  name: string;
  endpoint: string;
  v1Url: string;
  secret: string;
  instanceId: string;
  uiToken: string;
  v1ApiKey: string;
  hasCaPem: boolean;
  allowInsecurePublicHttp: boolean;
}

function newIdentifier(): string {
  const cryptoObj = globalThis.crypto;
  if (typeof cryptoObj?.randomUUID === 'function') return cryptoObj.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof cryptoObj?.getRandomValues === 'function') cryptoObj.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function emptyBinding(txId: string, opSeq: number): BindingRecord {
  return {
    schemaVersion: 2, txId, opSeq, stage: 'UNBOUND',
    targetNodeId: null, targetV1Url: null,
    originalSnapshot: null, operationSnapshot: null, previousBinding: null,
    bridgeSecretId: null, stagedSecretId: null, pendingDeleteSecretId: null,
    prevSecretIdsBefore: [], instanceId: null,
  };
}

const MAX_INSTANCE_ID_LENGTH = 128;
const validInstanceId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_INSTANCE_ID_LENGTH &&
  value.trim() === value && !/[\s\u0000-\u001f\u007f]/.test(value);

function containsCredential(instanceId: string, credentials: readonly string[]): boolean {
  return credentials.some(credential =>
    credential.length > 0 && (instanceId === credential || instanceId.includes(credential)));
}

interface CapturedRouteState {
  mainApi: string;
  chatCompletionSource: string;
  customApiFormat: string;
  customUrl: string;
  customModel: string;
  selectedProfile: unknown;
  selectedItem: unknown;
  activeSecret: string | null;
}

function normalizedConnectionSelection(value: unknown): unknown {
  if (value === null || value === undefined || value === '') return null;
  return cloneJson(value);
}

function routeValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => routeValueEqual(value, b[index]));
  }
  if (object(a) && object(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
      keys.every(key => Object.hasOwn(b, key) && routeValueEqual(a[key], b[key]));
  }
  return false;
}

function routeStateEqual(a: CapturedRouteState, b: CapturedRouteState): boolean {
  return a.mainApi === b.mainApi &&
    a.chatCompletionSource === b.chatCompletionSource &&
    a.customApiFormat === b.customApiFormat &&
    a.customUrl === b.customUrl &&
    a.customModel === b.customModel &&
    routeValueEqual(a.selectedProfile, b.selectedProfile) &&
    routeValueEqual(a.selectedItem, b.selectedItem) &&
    a.activeSecret === b.activeSecret;
}

const nodeLabel = (tx: { txId: string }) => BRIDGE_SECRET_LABEL_PREFIX + tx.txId.slice(0, 8);
const legacyLabel = (legacy: { txId?: unknown }) =>
  LEGACY_BRIDGE_SECRET_LABEL_PREFIX + (typeof legacy.txId === 'string' ? legacy.txId.slice(0, 8) : '');

function active(list: CustomSecretMeta[]): string | null {
  const ids = list.filter(s => s.active);
  if (ids.length > 1) throw new Error('Multiple active secrets');
  return ids[0]?.id ?? null;
}

type DeletePlan = { action: 'pause' } | { action: 'rotate'; id: string } |
  { action: 'delete' | 'absent'; keep: string | null };

export function classifySecretDeletion(list: CustomSecretMeta[], target: string, restore: string | null): DeletePlan {
  const current = active(list);
  const present = list.some(s => s.id === target);
  if (current && current !== target) return { action: present ? 'delete' : 'absent', keep: current };
  if (restore && restore !== target && list.some(s => s.id === restore)) return { action: 'rotate', id: restore };
  if (!present) return { action: 'absent', keep: null };
  // TT normalizes a list without an active entry by activating the first remaining secret.
  return list.length === 1 ? { action: 'delete', keep: null } : { action: 'pause' };
}

class Superseded extends Error {
  constructor() { super('Binding operation superseded'); }
}
class UnsafeCleanup extends Error {}

interface Writer { busy: boolean; seq: number }
const writers = new WeakMap<object, Writer>();

type BeforeState =
  | { kind: 'none' }
  | { kind: 'legacy'; record: LegacyBindingRecordV1 }
  | { kind: 'v2'; store: TtExtensionStoreV2 }
  | { kind: 'unsupported' };

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function validNodeRecord(value: unknown): value is TtNodeRecord {
  if (!object(value)) return false;
  if (typeof value.id !== 'string' || !value.id.trim()) return false;
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 48) return false;
  if (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 200)) return false;
  if (typeof value.endpoint !== 'string' || normalizeNodeEndpoint(value.endpoint) !== value.endpoint) return false;
  if (typeof value.v1Url !== 'string') return false;
  try { if (buildNodeV1Url(value.endpoint) !== value.v1Url) return false; } catch { return false; }
  if (typeof value.instanceId !== 'string' || !value.instanceId.trim() || value.instanceId !== value.instanceId.trim()) return false;
  if (typeof value.bridgeSecretId !== 'string' || !value.bridgeSecretId.trim()) return false;
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return false;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false;
  if (value.hasCaPem !== undefined && typeof value.hasCaPem !== 'boolean') return false;
  if (value.allowInsecurePublicHttp !== undefined && typeof value.allowInsecurePublicHttp !== 'boolean') return false;
  return true;
}

function parseStoreV2(raw: unknown): TtExtensionStoreV2 | null {
  if (!object(raw) || raw.schemaVersion !== 2) return null;
  if (!Array.isArray(raw.nodes)) return null;
  const ids = new Set<string>();
  for (const node of raw.nodes) {
    if (!validNodeRecord(node) || ids.has(node.id)) return null;
    ids.add(node.id);
  }
  if (raw.activeNodeId !== null && typeof raw.activeNodeId !== 'string') return null;
  if (raw.activeNodeId !== null && !ids.has(raw.activeNodeId)) return null;
  if (!object(raw.binding)) return null;
  const b = raw.binding;
  if (b.schemaVersion !== 2 || typeof b.txId !== 'string' || typeof b.opSeq !== 'number' ||
      typeof b.stage !== 'string' || !Array.isArray(b.prevSecretIdsBefore)) {
    return null;
  }
  return raw as unknown as TtExtensionStoreV2;
}

function classifyRaw(raw: unknown): BeforeState {
  if (raw === undefined || raw === null) return { kind: 'none' };
  if (!object(raw)) return { kind: 'unsupported' };
  if (raw.schemaVersion === 2) {
    const store = parseStoreV2(raw);
    return store ? { kind: 'v2', store } : { kind: 'unsupported' };
  }
  if (raw.schemaVersion === 1 && typeof raw.txId === 'string' && typeof raw.opSeq === 'number' &&
      typeof raw.stage === 'string') {
    return { kind: 'legacy', record: raw as unknown as LegacyBindingRecordV1 };
  }
  return { kind: 'unsupported' };
}

function rawRevisionKey(raw: unknown): string {
  if (raw === undefined || raw === null) return 'none';
  if (!object(raw)) return 'invalid';
  if (raw.schemaVersion === 2 && object(raw.binding)) {
    const b = raw.binding;
    return `2|${String(b.txId ?? '')}|${String(b.opSeq ?? '')}|${String(b.stage ?? '')}`;
  }
  if (raw.schemaVersion === 1) {
    return `1|${String(raw.txId ?? '')}|${String(raw.opSeq ?? '')}|${String(raw.stage ?? '')}`;
  }
  return 'unsupported';
}

function rawOpSeq(raw: unknown): number | null {
  if (!object(raw)) return null;
  if (raw.schemaVersion === 2 && object(raw.binding) && typeof raw.binding.opSeq === 'number') return raw.binding.opSeq;
  if (raw.schemaVersion === 1 && typeof raw.opSeq === 'number') return raw.opSeq;
  return null;
}

function isSupportedRaw(raw: unknown): boolean {
  if (!object(raw)) return false;
  return raw.schemaVersion === 1 || raw.schemaVersion === 2;
}

function legacyV1Url(port: unknown): string | null {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return 'http://127.0.0.1:' + port + '/v1';
}

function deriveRestoreSnapshot(snapshot: OriginalHostSnapshot, expectedUrl: string | null): OriginalHostSnapshot {
  const copy = cloneJson(snapshot);
  if (expectedUrl && copy.endpoint.custom_url) {
    copy.endpoint.custom_url = { ...copy.endpoint.custom_url, applied: expectedUrl };
  }
  return copy;
}

function sanitizedExternalSecret(currentActive: string | null, priorOriginal: string | null,
  nodes: TtNodeRecord[]): string | null {
  const isPlugin = (id: string | null): boolean => !!id && nodes.some(n => n.bridgeSecretId === id);
  if (isPlugin(currentActive)) {
    return priorOriginal && !isPlugin(priorOriginal) ? priorOriginal : null;
  }
  return currentActive;
}

function previousBindingOf(node: TtNodeRecord): PreviousBinding {
  return { nodeId: node.id, v1Url: node.v1Url, bridgeSecretId: node.bridgeSecretId, instanceId: node.instanceId };
}

function tryWriteNodeToken(nodeId: string, entry: StoredNodeToken,
  storage?: StorageLike): { stored: boolean; error?: string } {
  try {
    writeNodeToken(nodeId, entry, storage);
    return { stored: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      stored: false,
      error: `TOKEN_STORAGE_FAILED: 无法保存本机访问令牌，请重新配对或检查浏览器存储权限（${detail}）`,
    };
  }
}

function tryDeleteNodeToken(nodeId: string, storage?: StorageLike): boolean {
  try { deleteNodeToken(nodeId, storage); return true; } catch { return false; }
}

function tryClearLegacyAuth(storage?: StorageLike): void {
  try { clearLegacyRememberedAuth(storage); } catch { /* Stale v1 keys must not break committed v2 state. */ }
}

// Hold an independent expectation. A TT revision conflict may replace or mutate the live journal.
class Operation {
  readonly host: TtHostAdapter;
  readonly writer: Writer;
  readonly seq: number;
  private expectedRaw: unknown;
  private readonly beforeRawValue: unknown;
  private baseNodesValue: TtNodeRecord[];
  private baseActiveNodeIdValue: string | null;

  constructor(host: TtHostAdapter, writer: Writer, seq: number, beforeRaw: unknown, before: BeforeState) {
    this.host = host;
    this.writer = writer;
    this.seq = seq;
    this.expectedRaw = cloneJson(beforeRaw);
    this.beforeRawValue = cloneJson(beforeRaw);
    this.baseNodesValue = before.kind === 'v2' ? cloneJson(before.store.nodes) : [];
    this.baseActiveNodeIdValue = before.kind === 'v2' ? before.store.activeNodeId : null;
  }

  get baseNodes(): TtNodeRecord[] { return cloneJson(this.baseNodesValue); }
  get baseActiveNodeId(): string | null { return this.baseActiveNodeIdValue; }
  get expectedStore(): TtExtensionStoreV2 | undefined {
    const raw = this.expectedRaw;
    return object(raw) && raw.schemaVersion === 2 ? raw as unknown as TtExtensionStoreV2 : undefined;
  }
  get current(): BindingRecord | undefined { return this.expectedStore?.binding; }

  check() {
    const live = this.host.extensionSettings[EXTENSION_KEY];
    if (this.writer.seq !== this.seq || rawRevisionKey(live) !== rawRevisionKey(this.expectedRaw)) {
      throw new Superseded();
    }
  }
  async wait<T>(work: Promise<T>): Promise<T> {
    try { return await work; } finally { this.check(); }
  }
  private writeSettingsRaw(raw: unknown) {
    if (raw === undefined) delete this.host.extensionSettings[EXTENSION_KEY];
    else this.host.extensionSettings[EXTENSION_KEY] = cloneJson(raw);
  }
  publishRaw(nextRaw: unknown) {
    this.check();
    this.expectedRaw = cloneJson(nextRaw);
    this.writeSettingsRaw(nextRaw);
  }
  async saveRaw(nextRaw: unknown) {
    if (object(nextRaw) && nextRaw.schemaVersion === 2 && object(nextRaw.binding) &&
        nextRaw.binding.opSeq === this.seq) {
      const id = this.host.getBridgeProfileId();
      if (id) nextRaw.binding.bridgeProfileId = id;
      else delete nextRaw.binding.bridgeProfileId;
    }
    this.publishRaw(nextRaw);
    if (!await this.wait(this.host.saveSettings())) throw new Error('Settings save failed');
    this.check();
  }
  async prepareRaw(nextRaw: unknown) {
    const before = this.expectedRaw;
    try { await this.saveRaw(nextRaw); }
    catch (error) {
      const live = this.host.extensionSettings[EXTENSION_KEY];
      if (this.writer.seq === this.seq) {
        const liveSeq = rawOpSeq(live);
        if (live === undefined || live === null ||
            (isSupportedRaw(live) && (liveSeq === null || liveSeq <= this.seq))) {
          if (before === undefined) delete this.host.extensionSettings[EXTENSION_KEY];
          else this.host.extensionSettings[EXTENSION_KEY] = cloneJson(before);
        }
      }
      throw error;
    }
  }

  private buildStore(tx: BindingRecord, override?: { nodes: TtNodeRecord[]; activeNodeId: string | null }): TtExtensionStoreV2 {
    return {
      schemaVersion: 2,
      nodes: cloneJson(override ? override.nodes : this.baseNodesValue),
      activeNodeId: override ? override.activeNodeId : this.baseActiveNodeIdValue,
      binding: cloneJson(tx),
    };
  }
  saveTx(tx: BindingRecord, override?: { nodes: TtNodeRecord[]; activeNodeId: string | null }) {
    return this.saveRaw(this.buildStore(tx, override));
  }
  prepareTx(tx: BindingRecord) {
    return this.prepareRaw(this.buildStore(tx));
  }
  saveStore(store: TtExtensionStoreV2) { return this.saveRaw(store); }

  /** Undo a PREPARED journal back to the exact persisted pre-transaction state. */
  revertPrepared() {
    return this.prepareRaw(cloneJson(this.beforeRawValue));
  }

  async recovery(tx: BindingRecord, error: unknown): Promise<BindingRecord> {
    const recoveryReason = error instanceof UnsafeCleanup ? error.message :
      'Could not verify secret cleanup or settings. Check Custom secrets and retry recovery.';
    const record: BindingRecord = { ...cloneJson(tx), stage: 'RECOVERY_REQUIRED', recoveryReason };
    try { await this.saveTx(record); }
    catch { this.check(); }
    return record;
  }
  async recoveryLegacyRecord(legacy: LegacyBindingRecordV1, error: unknown): Promise<LegacyBindingRecordV1> {
    const recoveryReason = error instanceof UnsafeCleanup ? error.message :
      'Could not verify legacy cleanup or settings. Review Custom secrets and retry recovery.';
    const record: LegacyBindingRecordV1 = { ...cloneJson(legacy), stage: 'RECOVERY_REQUIRED', recoveryReason };
    try { await this.saveRaw(record); }
    catch { this.check(); }
    return record;
  }

  read() { return this.wait(this.host.readCustomSecrets()); }
  idle() {
    this.check();
    if (this.host.isGenerating()) throw new TtBindingError('GENERATION_IN_PROGRESS', 'Generation in progress');
  }
  async owns(url: string, id: string) {
    const secrets = await this.read();
    this.check();
    return this.host.ownsConnection(url) && active(secrets) === id;
  }

  async remove(target: string, restore: string | null) {
    const list = await this.read();
    this.idle();
    const plan = classifySecretDeletion(list, target, restore);
    if (plan.action === 'absent') return;
    if (plan.action === 'pause') throw new UnsafeCleanup(
      'Deleting the Bridge key would activate an unknown secret. Select a trusted Custom secret and retry.');
    const keep = plan.action === 'rotate' ? plan.id : plan.keep;
    if (plan.action === 'rotate') {
      const rotated = await this.wait(this.host.rotateCustomSecret(plan.id));
      if (active(rotated) !== keep) throw new Error('Secret rotation failed');
      if (!rotated.some(s => s.id === target)) return;
    }
    this.idle();
    const after = await this.wait(this.host.deleteCustomSecret(target));
    if (active(after) !== keep || (!keep && after.length)) throw new Error('Unexpected secret activation');
  }

  /**
   * Delete a pending old Bridge secret without touching the active route or any
   * currently active secret. Used when the user has switched to an external API.
   */
  async deleteInactiveOldSecret(target: string, protectedBridgeId: string): Promise<'deleted' | 'absent'> {
    const list = await this.read();
    const meta = list.find(s => s.id === target);
    if (!meta) return 'absent';
    if (target === protectedBridgeId) {
      throw new UnsafeCleanup(
        '待清理的旧密钥仍与当前 Bridge 密钥相同，已拒绝删除以保护当前配置。请重新配对或检查 Custom secrets。');
    }
    if (meta.active) {
      throw new UnsafeCleanup(
        '待清理的旧密钥当前处于激活状态，为避免误删外部 API 正在使用的密钥已拒绝删除。请先选择其他密钥后重试恢复。');
    }
    const activeBefore = list.filter(s => s.active).map(s => s.id).sort();
    if (activeBefore.length === 0 && list.length > 1) {
      throw new UnsafeCleanup(
        '删除旧密钥会导致未知密钥被自动激活，为保护外部 API 已拒绝清理。请检查 Custom secrets 后重试恢复。');
    }
    this.idle();
    const after = await this.wait(this.host.deleteCustomSecret(target));
    if (after.some(s => s.id === target)) throw new Error('Secret deletion failed');
    const activeAfter = after.filter(s => s.active).map(s => s.id).sort();
    if (activeBefore.length !== activeAfter.length ||
        activeBefore.some((id, index) => id !== activeAfter[index])) {
      throw new UnsafeCleanup('删除旧 Bridge 密钥后激活密钥发生变化，请检查 Custom secrets 后重试恢复。');
    }
    return 'deleted';
  }

  candidate(tx: { prevSecretIdsBefore: string[]; txId: string }, list: CustomSecretMeta[], labelText = nodeLabel(tx)) {
    const before = new Set(tx.prevSecretIdsBefore);
    const candidates = list.filter(s => !before.has(s.id) && s.label === labelText);
    if (candidates.length > 1) throw new UnsafeCleanup('Multiple new keys match this transaction. Review Custom secrets.');
    return candidates[0]?.id ?? null;
  }

  async stageKey(tx: BindingRecord, value: string, forbiddenValues: readonly string[],
    reusableExistingId: string | null): Promise<{ id: string; reusedExisting: boolean }> {
    this.idle();
    const labelText = nodeLabel(tx);
    const before = new Set(tx.prevSecretIdsBefore);
    let list: CustomSecretMeta[];
    let writeFailed = false;
    try { list = await this.wait(this.host.writeCustomSecret(value, labelText, forbiddenValues)); }
    catch {
      writeFailed = true;
      this.check();
      // A failed response is not proof that write_secret failed on disk.
      list = await this.read();
    }
    this.check();
    const sameLabel = list.filter(s => s.label === labelText);
    const newCandidates = sameLabel.filter(s => !before.has(s.id));
    if (newCandidates.length > 1) {
      throw new UnsafeCleanup('Multiple new keys match this transaction. Review Custom secrets.');
    }
    if (newCandidates.length === 1) return { id: newCandidates[0]!.id, reusedExisting: false };
    if (reusableExistingId) {
      const existing = list.find(s => s.id === reusableExistingId);
      const updatedInPlace = !!existing && existing.label === labelText;
      const unchangedButAccepted = !!existing && !writeFailed && existing.active;
      if (updatedInPlace || unchangedButAccepted) return { id: reusableExistingId, reusedExisting: true };
    }
    const reusedExisting = sameLabel.filter(s => before.has(s.id));
    if (reusedExisting.length > 1) {
      throw new UnsafeCleanup('Multiple existing keys match this transaction. Review Custom secrets.');
    }
    if (reusedExisting.length === 1 && !writeFailed) {
      return { id: reusedExisting[0]!.id, reusedExisting: true };
    }
    throw new Error('No new Bridge secret');
  }

  // Past the durable BOUND save, failures may defer cleanup, never undo the new key.
  async finishBound(tx: BindingRecord) {
    const store = this.expectedStore;
    const node = tx.targetNodeId ? store?.nodes.find(n => n.id === tx.targetNodeId) : undefined;
    const url = node?.v1Url ?? tx.targetV1Url;
    const id = node?.bridgeSecretId ?? tx.bridgeSecretId;
    if (!url || !id) return false;
    const pending = tx.pendingDeleteSecretId;
    let cleaned = false;
    if (pending && pending !== id) {
      try {
        const list = await this.read();
        if (this.host.ownsConnection(url) && active(list) === id) {
          this.idle();
          // Never rotate a newly selected key back to the Bridge during deferred cleanup.
          if (list.some(s => s.id === pending)) {
            const after = await this.wait(this.host.deleteCustomSecret(pending));
            if (active(after) !== id) return false;
          }
          cleaned = true;
        }
      } catch { this.check(); }
    }
    try {
      if (!await this.owns(url, id)) return false;
      this.check();
      this.host.setOnlineStatus(BRIDGE_MODEL_ID);
      if (cleaned) {
        const currentStore = this.expectedStore;
        if (currentStore) {
          const updatedStore: TtExtensionStoreV2 = {
            ...cloneJson(currentStore),
            binding: { ...cloneJson(tx), opSeq: this.seq, pendingDeleteSecretId: null },
          };
          try { await this.saveStore(updatedStore); }
          catch { try { this.publishRaw(cloneJson(currentStore)); } catch { /* keep live revision */ } }
        }
      }
      return true;
    } catch { this.check(); return false; }
  }

  private restoredBindingForExternalOrOwned(tx: BindingRecord): { binding: BindingRecord; activeNodeId: string | null } {
    const previous = tx.previousBinding;
    if (previous) {
      const base = emptyBinding(tx.txId, this.seq);
      return {
        binding: {
          ...base, stage: 'BOUND', targetNodeId: previous.nodeId, targetV1Url: previous.v1Url,
          originalSnapshot: tx.originalSnapshot ? cloneJson(tx.originalSnapshot) : null,
          bridgeSecretId: previous.bridgeSecretId, instanceId: previous.instanceId,
        },
        activeNodeId: previous.nodeId,
      };
    }
    const baseActive = this.baseActiveNodeIdValue;
    if (baseActive && tx.originalSnapshot) {
      const node = this.baseNodesValue.find(n => n.id === baseActive);
      if (node) {
        const base = emptyBinding(tx.txId, this.seq);
        return {
          binding: {
            ...base, stage: 'BOUND', targetNodeId: node.id, targetV1Url: node.v1Url,
            originalSnapshot: cloneJson(tx.originalSnapshot),
            bridgeSecretId: node.bridgeSecretId, instanceId: node.instanceId,
          },
          activeNodeId: node.id,
        };
      }
    }
    const keepActive = baseActive && this.baseNodesValue.some(n => n.id === baseActive) ? baseActive : null;
    return { binding: emptyBinding(tx.txId, this.seq), activeNodeId: keepActive };
  }

  async rollbackCredential(tx: BindingRecord): Promise<void> {
    let current: BindingRecord = { ...cloneJson(tx), stage: 'ROLLING_BACK', opSeq: this.seq };
    delete current.recoveryReason;
    try {
      this.idle();
      const snapshot = tx.originalSnapshot;
      const opSnap = tx.operationSnapshot ?? snapshot;
      if (!snapshot || !opSnap || !tx.targetV1Url) throw new UnsafeCleanup('Missing original binding snapshot');
      const previous = tx.previousBinding;
      const priorActive = previous?.bridgeSecretId ?? opSnap.activeSecret?.original ??
        snapshot.activeSecret?.original ?? null;
      const list = await this.read();
      const found = this.candidate(tx, list);
      let staged = tx.stagedSecretId;
      if (staged) {
        const baseNode = this.baseNodesValue.find(n => n.id === tx.targetNodeId);
        const reusableOldId = tx.operation === 'update_credentials'
          ? (previous?.nodeId === tx.targetNodeId ? previous.bridgeSecretId : baseNode?.bridgeSecretId ?? null)
          : null;
        const reusedAllowed = tx.prevSecretIdsBefore.includes(staged) && staged === reusableOldId;
        if ((tx.prevSecretIdsBefore.includes(staged) && !reusedAllowed) || (found && found !== staged)) {
          throw new UnsafeCleanup('Staged key conflicts with the secret history. Review Custom secrets.');
        }
      } else if (found) {
        staged = found;
      }
      current = { ...current, stagedSecretId: staged };
      await this.saveTx(current);
      this.idle();
      const reusedExisting = !!staged && tx.prevSecretIdsBefore.includes(staged);
      if (current.pendingDeleteSecretId && current.pendingDeleteSecretId !== staged) {
        await this.remove(current.pendingDeleteSecretId, staged ?? priorActive);
      }
      if (staged && !reusedExisting) {
        await this.remove(staged, priorActive);
      } else if (staged && reusedExisting) {
        const currentList = await this.read();
        this.idle();
        const cur = active(currentList);
        if (cur === staged && priorActive && priorActive !== staged) {
          if (!currentList.some(s => s.id === priorActive)) {
            throw new UnsafeCleanup('Previous active key is missing. Select a trusted secret and retry.');
          }
          const rotated = await this.wait(this.host.rotateCustomSecret(priorActive));
          if (active(rotated) !== priorActive) throw new Error('Secret rotation failed');
        }
      }
      this.idle();
      this.host.restoreConnection(opSnap);
      if (opSnap.bridgeProfile !== undefined) {
        this.host.restoreBridgeProfile(opSnap);
      } else if (previous) {
        this.host.syncBridgeProfileSecret(previous.v1Url, previous.bridgeSecretId);
      } else if (this.baseNodesValue.length === 0) {
        this.host.removeBridgeProfile();
      }
      const restored = this.restoredBindingForExternalOrOwned(tx);
      const resultStore: TtExtensionStoreV2 = {
        schemaVersion: 2,
        nodes: cloneJson(this.baseNodesValue),
        activeNodeId: restored.activeNodeId,
        binding: restored.binding,
      };
      await this.saveStore(resultStore);
    } catch (error) {
      this.check();
      await this.recovery(current, error);
    }
  }

  async recoverDeleteActive(tx: BindingRecord): Promise<void> {
    let current: BindingRecord = { ...cloneJson(tx), stage: 'ROLLING_BACK', opSeq: this.seq };
    delete current.recoveryReason;
    try {
      this.idle();
      const snapshot = tx.originalSnapshot;
      if (!snapshot || !tx.targetV1Url || !tx.bridgeSecretId) {
        throw new UnsafeCleanup('Missing original binding snapshot');
      }
      await this.saveTx(current);
      this.idle();
      await this.remove(tx.bridgeSecretId, snapshot.activeSecret?.original ?? null);
      this.idle();
      this.host.restoreConnection(deriveRestoreSnapshot(snapshot, tx.targetV1Url));
      this.host.removeBridgeProfile();
      const nodesAfter = this.baseNodesValue.filter(n => n.id !== tx.targetNodeId);
      const finalBinding = emptyBinding(tx.txId, this.seq);
      await this.saveStore({
        schemaVersion: 2, nodes: nodesAfter, activeNodeId: null, binding: finalBinding,
      });
    } catch (error) {
      this.check();
      await this.recovery(current, error);
    }
  }

  async rollbackSwitch(tx: BindingRecord): Promise<void> {
    let current: BindingRecord = { ...cloneJson(tx), stage: 'ROLLING_BACK', opSeq: this.seq };
    delete current.recoveryReason;
    try {
      this.idle();
      const opSnap = tx.operationSnapshot ?? tx.originalSnapshot;
      if (!opSnap || !tx.targetV1Url) throw new UnsafeCleanup('Missing operation snapshot');
      const targetNode = this.baseNodesValue.find(n => n.id === tx.targetNodeId);
      const targetSecret = tx.stagedSecretId ?? targetNode?.bridgeSecretId ?? null;
      const previous = tx.previousBinding;
      const priorActive = previous?.bridgeSecretId ?? opSnap.activeSecret?.original ?? null;
      await this.saveTx(current);
      this.idle();
      if (targetSecret) {
        const currentList = await this.read();
        this.idle();
        const cur = active(currentList);
        if (cur === targetSecret) {
          if (priorActive && priorActive !== targetSecret && currentList.some(s => s.id === priorActive)) {
            const rotated = await this.wait(this.host.rotateCustomSecret(priorActive));
            if (active(rotated) !== priorActive) throw new Error('Secret rotation failed');
          } else if (priorActive !== targetSecret) {
            throw new UnsafeCleanup('Previous active key is missing. Select a trusted secret and retry recovery.');
          }
        }
      }
      this.idle();
      this.host.restoreConnection(opSnap);
      if (opSnap.bridgeProfile !== undefined) {
        this.host.restoreBridgeProfile(opSnap);
      } else if (previous) {
        this.host.syncBridgeProfileSecret(previous.v1Url, previous.bridgeSecretId);
      } else if (this.baseNodesValue.length === 0) {
        this.host.removeBridgeProfile();
      }
      const restored = this.restoredBindingForExternalOrOwned(tx);
      const resultStore: TtExtensionStoreV2 = {
        schemaVersion: 2,
        nodes: cloneJson(this.baseNodesValue),
        activeNodeId: restored.activeNodeId,
        binding: restored.binding,
      };
      await this.saveStore(resultStore);
    } catch (error) {
      this.check();
      await this.recovery(current, error);
    }
  }
}

export class ExternalBinding {
  private readonly host: TtHostAdapter;
  private readonly options: BindingOptions;

  constructor(host: TtHostAdapter, options: BindingOptions = {}) {
    this.host = host;
    this.options = options;
  }

  get store(): TtExtensionStoreV2 | undefined {
    const info = classifyRaw(this.host.extensionSettings[EXTENSION_KEY]);
    return info.kind === 'v2' ? cloneJson(info.store) : undefined;
  }
  get record(): BindingRecord | undefined {
    const info = classifyRaw(this.host.extensionSettings[EXTENSION_KEY]);
    return info.kind === 'v2' ? cloneJson(info.store.binding) : undefined;
  }
  get nodes(): TtNodeRecord[] { return this.store?.nodes ?? []; }
  get activeNodeId(): string | null { return this.store?.activeNodeId ?? null; }

  private async exclusive<T>(run: (op: Operation, before: BeforeState) => Promise<T>): Promise<T> {
    const settings = this.host.extensionSettings;
    const writer = writers.get(settings) ?? { busy: false, seq: 0 };
    if (writer.busy) throw new TtBindingError('OPERATION_BUSY', 'Binding busy');
    writers.set(settings, writer);
    writer.busy = true;
    try {
      const beforeRaw = settings[EXTENSION_KEY];
      const before = classifyRaw(beforeRaw);
      let beforeSeq = 0;
      if (before.kind === 'legacy') beforeSeq = Number.isSafeInteger(before.record.opSeq) ? before.record.opSeq : 0;
      else if (before.kind === 'v2') beforeSeq = Number.isSafeInteger(before.store.binding.opSeq) ? before.store.binding.opSeq : 0;
      writer.seq = Math.max(writer.seq, beforeSeq) + 1;
      return await run(new Operation(this.host, writer, writer.seq, beforeRaw, before), before);
    } finally { writer.busy = false; }
  }

  private assertReadyForOperation(store: TtExtensionStoreV2 | null): void {
    if (!store) return;
    const stage = store.binding.stage;
    if (stage !== 'UNBOUND' && stage !== 'BOUND') {
      throw new TtBindingError('RECOVERY_REQUIRED', 'Recover previous transaction first');
    }
    if (store.binding.pendingDeleteSecretId) {
      throw new TtBindingError('RECOVERY_REQUIRED', 'Pending secret cleanup must be recovered first');
    }
  }

  private requireMatchingNodeToken(node: TtNodeRecord): StoredNodeToken {
    const token = readNodeToken(node.id, this.options.storage);
    if (!token) {
      throw new TtBindingError('TOKEN_MISSING', '本机缺少该节点的访问令牌，请重新粘贴配对串进行配对。');
    }
    const issue = validateStoredNodeToken(token, { ...node, clientId: this.options.clientId });
    if (issue === 'instance_mismatch') {
      throw new TtBindingError('INSTANCE_MISMATCH', '本机访问令牌与节点实例或地址不匹配，请重新配对。');
    }
    if (issue) throw new TtBindingError('TOKEN_MISSING', '访问令牌未绑定当前客户端，请重新粘贴配对串。');
    return token;
  }

  private captureCurrentRoute(activeSecret: string | null): CapturedRouteState {
    const diagnostic: CurrentRouteDiagnostic = this.host.readCurrentRoute(null, null);
    return {
      mainApi: diagnostic.mainApi,
      chatCompletionSource: diagnostic.chatCompletionSource,
      customApiFormat: diagnostic.customApiFormat,
      customUrl: diagnostic.customUrl,
      customModel: diagnostic.customModel,
      selectedProfile: normalizedConnectionSelection(diagnostic.selectedProfile),
      selectedItem: normalizedConnectionSelection(diagnostic.selectedItem),
      activeSecret,
    };
  }

  private async verifyPreparedRoute(op: Operation, expected: CapturedRouteState,
    signal?: AbortSignal): Promise<void> {
    op.check();
    if (signal?.aborted) {
      await op.revertPrepared();
      op.check();
      signal.throwIfAborted();
    }
    let liveList: CustomSecretMeta[];
    try {
      liveList = await op.read();
    } catch (error) {
      if (error instanceof Superseded) throw error;
      await op.revertPrepared();
      op.check();
      throw new TtBindingError('ROUTE_CHANGED',
        '无法重新读取当前密钥状态以确认路由未变，已中止接管并撤销准备中的事务，不会覆盖您的最新设置。');
    }
    op.check();
    if (signal?.aborted) {
      await op.revertPrepared();
      op.check();
      signal.throwIfAborted();
    }
    let liveActive: string | null;
    try {
      liveActive = active(liveList);
    } catch {
      await op.revertPrepared();
      op.check();
      throw new TtBindingError('ROUTE_CHANGED',
        '检测到密钥激活状态异常，已中止接管并撤销准备中的事务，不会覆盖您的最新设置。');
    }
    let liveRoute: CapturedRouteState;
    try {
      liveRoute = this.captureCurrentRoute(liveActive);
    } catch {
      await op.revertPrepared();
      op.check();
      throw new TtBindingError('ROUTE_CHANGED',
        '无法重新读取当前宿主路由以确认未发生变化，已中止接管并撤销准备中的事务，不会覆盖您的最新设置。');
    }
    if (!routeStateEqual(expected, liveRoute)) {
      await op.revertPrepared();
      op.check();
      throw new TtBindingError('ROUTE_CHANGED',
        '检测到宿主路由或激活密钥在异步保存期间被修改，已中止接管并撤销准备中的事务，不会覆盖您的最新设置。');
    }
  }

  private async cleanupPendingSecret(op: Operation, binding: BindingRecord,
    node: TtNodeRecord, signal?: AbortSignal): Promise<void> {
    const pending = binding.pendingDeleteSecretId;
    if (!pending) return;
    signal?.throwIfAborted();
    await this.host.withConnectionValidationSuspended('agy-tt-cleanup', async () => {
      signal?.throwIfAborted();
      await op.deleteInactiveOldSecret(pending, node.bridgeSecretId);
    });
    op.check();
    signal?.throwIfAborted();
    const latestStore = op.expectedStore;
    if (!latestStore) throw new UnsafeCleanup('Missing binding store after cleanup');
    const nextBinding: BindingRecord = {
      ...cloneJson(latestStore.binding),
      opSeq: op.seq,
      stage: 'BOUND',
      pendingDeleteSecretId: null,
    };
    delete nextBinding.recoveryReason;
    delete nextBinding.recoveryMode;
    await op.saveStore({ ...cloneJson(latestStore), binding: nextBinding });
  }

  private async tryCleanupPendingSecret(op: Operation, node: TtNodeRecord,
    binding: BindingRecord, signal?: AbortSignal): Promise<{ ok: true; store: TtExtensionStoreV2; binding: BindingRecord } | { ok: false }> {
    try {
      await this.cleanupPendingSecret(op, binding, node, signal);
      const latest = op.expectedStore;
      if (!latest || latest.binding.stage !== 'BOUND' || latest.binding.pendingDeleteSecretId) {
        return { ok: false };
      }
      return { ok: true, store: cloneJson(latest), binding: cloneJson(latest.binding) };
    } catch (error) {
      if (error instanceof Superseded) throw error;
      if (signal?.aborted) throw error;
      op.check();
      const detail = error instanceof Error ? error.message : String(error);
      const failure = error instanceof UnsafeCleanup
        ? error
        : new UnsafeCleanup('无法安全清理旧 Bridge 密钥，请检查 Custom secrets 后重试恢复（' + detail + '）');
      const marked: BindingRecord = { ...cloneJson(binding), recoveryMode: 'cleanup_only' };
      try { await op.recovery(marked, failure); }
      catch (recoveryError) { op.check(); throw recoveryError; }
      return { ok: false };
    }
  }

  private normalizePairing(pairing: NodePairingInput, pairResult: PairResultLike,
    allowInsecurePublicHttp?: boolean): NormalizedPairing {
    if (!object(pairing)) throw new TtBindingError('INVALID_PAIRING', '待配对节点信息缺失，请重新粘贴配对串。');
    const name = typeof pairing.name === 'string' ? pairing.name.trim() : '';
    if (!name || name.length > 48) {
      throw new TtBindingError('INVALID_PAIRING', '节点名称缺失或过长，请重新粘贴配对串。');
    }
    const endpoint = normalizeNodeEndpoint(pairing.endpoint);
    if (!endpoint) throw new TtBindingError('INVALID_ENDPOINT', '节点地址无效或不被允许，请重新粘贴配对串。');
    const v1Url = buildNodeV1Url(endpoint);
    if (typeof pairing.v1Url === 'string' && pairing.v1Url !== v1Url) {
      throw new TtBindingError('INVALID_ENDPOINT', '节点 V1 地址与节点地址不匹配，请重新粘贴配对串。');
    }
    if (typeof pairing.secret !== 'string' || !pairing.secret.trim() ||
        pairing.secret !== pairing.secret.trim() || /[\s\u0000-\u001f\u007f]/.test(pairing.secret) ||
        pairing.secret.length > 512) {
      throw new TtBindingError('INVALID_PAIRING', '节点配对密钥格式无效，请重新粘贴配对串。');
    }
    const security = classifyEndpointSecurity(endpoint);
    if (!security.ok) throw new TtBindingError('INVALID_ENDPOINT', '节点地址无效或不允许访问，请重新粘贴配对串。');
    const isPublicHttp = security.category === 'public_http' || security.requiresInsecureConfirm;
    if (isPublicHttp && allowInsecurePublicHttp !== true) {
      throw new TtBindingError('PUBLIC_HTTP_CONFIRM_REQUIRED',
        '该节点使用公网明文 HTTP，请确认风险后再启用。');
    }
    if (!object(pairResult)) throw new TtBindingError('INVALID_PAIRING', '配对结果缺失，请重新配对。');
    const uiToken = pairResult.uiToken;
    const v1ApiKey = pairResult.v1ApiKey;
    const instanceId = typeof pairResult.instanceId === 'string' ? pairResult.instanceId : '';
    if (!isValidBridgeSecretToken(uiToken) || !isValidBridgeSecretToken(v1ApiKey)) {
      throw new TtBindingError('INVALID_PAIRING', '配对凭据格式无效，请重新配对。');
    }
    if (!validInstanceId(instanceId)) {
      throw new TtBindingError('INVALID_PAIRING_RESPONSE', '节点实例标识格式无效或超出长度限制，已拒绝接入。');
    }
    if (containsCredential(instanceId, [pairing.secret, uiToken, v1ApiKey])) {
      throw new TtBindingError('INVALID_PAIRING_RESPONSE',
        '节点实例标识与配对凭据未隔离，已拒绝接入。');
    }
    if (uiToken === v1ApiKey || uiToken === pairing.secret || v1ApiKey === pairing.secret) {
      throw new TtBindingError('INVALID_PAIRING', '配对凭据未隔离，已拒绝接入。');
    }
    if (pairResult.v1Path !== undefined && pairResult.v1Path !== BRIDGE_V1_PATH) {
      throw new TtBindingError('INVALID_PAIRING', '节点 V1 路径不符合当前协议版本。');
    }
    if (pairResult.bridgeModel !== undefined && !isBridgeModelId(pairResult.bridgeModel)) {
      throw new TtBindingError('INVALID_PAIRING', '节点使用的桥接模型不符合当前协议版本。');
    }
    const hasCaPem = pairing.hasCaPem === true || (typeof pairing.caPem === 'string' && pairing.caPem.length > 0);
    return {
      name, endpoint, v1Url, secret: pairing.secret, instanceId, uiToken, v1ApiKey,
      hasCaPem, allowInsecurePublicHttp: isPublicHttp,
    };
  }

  addAndActivateNode(input: AddAndActivateNodeInput) {
    return this.saveCredentials(input);
  }

  updateNodeCredentials(nodeId: string, input: AddAndActivateNodeInput, options: { activate?: boolean } = {}) {
    return this.saveCredentials(input, { nodeId, activate: options.activate === true });
  }

  private saveCredentials({ pairing, pairResult, note, allowInsecurePublicHttp, timeoutMs, signal }: AddAndActivateNodeInput,
    edit?: { nodeId: string; activate: boolean }) {
    return this.exclusive<AddAndActivateResult>(async (op, before) => {
      op.idle();
      if (before.kind === 'legacy') {
        throw new TtBindingError('MIGRATION_REQUIRED', '旧版配对记录尚未迁移，请先执行启动恢复或一键重试恢复。');
      }
      if (before.kind === 'unsupported') {
        throw new TtBindingError('UNSUPPORTED_SCHEMA', '绑定记录版本不兼容。');
      }
      const storeBefore = before.kind === 'v2' ? before.store : null;
      this.assertReadyForOperation(storeBefore);
      const normalized = this.normalizePairing(pairing, pairResult, allowInsecurePublicHttp);
      const nodesBefore = storeBefore ? cloneJson(storeBefore.nodes) : [];
      const activeBefore = storeBefore?.activeNodeId ?? null;
      if (pairResult.clientId !== undefined && (!isValidTtClientIdToken(pairResult.clientId) ||
          (this.options.clientId !== undefined && this.options.clientId !== pairResult.clientId))) {
        throw new TtBindingError('INVALID_PAIRING_RESPONSE', '配对结果与当前客户端不匹配。');
      }
      const tokenClientId = pairResult.clientId ?? this.options.clientId;
      const saveToken = (id: string) => tryWriteNodeToken(id, {
        instanceId: normalized.instanceId, endpoint: normalized.endpoint, uiToken: normalized.uiToken,
        ...(tokenClientId ? { clientId: tokenClientId } : {}),
      }, this.options.storage);
      if (edit) {
        const target = nodesBefore.find(n => n.id === edit.nodeId);
        if (!target) throw new TtBindingError('NODE_NOT_FOUND');
        if (nodesBefore.some(n => n.id !== target.id && n.instanceId === normalized.instanceId)) {
          throw new TtBindingError('INSTANCE_CONFLICT');
        }
        if (target.instanceId !== normalized.instanceId) throw new TtBindingError('INSTANCE_MISMATCH');
      }
      const existingMatches = nodesBefore.filter(n => n.instanceId === normalized.instanceId);
      if (existingMatches.length > 1) {
        throw new TtBindingError('INSTANCE_CONFLICT', '存在多个本地节点占用同一实例 ID，请先清理重复节点。');
      }
      const existing = existingMatches[0] ?? null;
      for (const n of nodesBefore) {
        if (existing && n.id === existing.id) continue;
        if (normalizeNodeEndpoint(n.endpoint) === normalized.endpoint && n.instanceId !== normalized.instanceId) {
          throw new TtBindingError('INSTANCE_CONFLICT',
            `节点地址已被另一实例「${n.name}」占用，请先删除旧节点或确认更新该节点后再试。`);
        }
      }
      const buildNode = (id: string, bridgeSecretId: string): TtNodeRecord => {
        const now = Date.now();
        const trimmed = typeof note === 'string' ? note.trim().slice(0, 200) : existing?.note;
        return {
          id, bridgeSecretId, name: normalized.name, endpoint: normalized.endpoint,
          v1Url: normalized.v1Url, instanceId: normalized.instanceId,
          createdAt: existing?.createdAt ?? now, updatedAt: now,
          ...(trimmed ? { note: trimmed } : {}),
          ...(normalized.hasCaPem ? { hasCaPem: true } : {}),
          ...(normalized.allowInsecurePublicHttp ? { allowInsecurePublicHttp: true } : {}),
        };
      };
      if (edit && !edit.activate && existing && storeBefore &&
          (activeBefore !== existing.id || !this.host.readCurrentRoute(existing.v1Url, existing.bridgeSecretId).matchesTarget)) {
        signal?.throwIfAborted();
        // TT writeSecret implicitly selects the new key. Keep the standby key until explicit activation.
        const node = buildNode(existing.id, existing.bridgeSecretId);
        const store = { ...storeBefore, nodes: nodesBefore.map(n => n.id === node.id ? node : n),
          binding: { ...storeBefore.binding, opSeq: op.seq, txId: newIdentifier() } };
        await op.prepareRaw(store);
        const token = saveToken(node.id);
        return { store, record: store.binding, node, owned: false, tokenStored: token.stored,
          ...(token.error ? { tokenError: token.error } : {}) };
      }
      const list = await op.read();
      op.idle();
      signal?.throwIfAborted();
      const currentActive = active(list);
      const ownedNode = currentActive
        ? nodesBefore.find(n => n.bridgeSecretId === currentActive && this.host.ownsConnection(n.v1Url)) ?? null
        : null;
      const existingOriginal = storeBefore?.binding.originalSnapshot ?? null;
      const previousBinding = ownedNode ? previousBindingOf(ownedNode) : null;
      let txOriginalSnapshot: OriginalHostSnapshot;
      let operationSnapshot: OriginalHostSnapshot;
      let newCycleSnapshot: OriginalHostSnapshot | null = null;
      let originalWasNewCycle = false;
      if (ownedNode) {
        operationSnapshot = this.host.snapshot(normalized.v1Url, currentActive);
        txOriginalSnapshot = existingOriginal ?? cloneJson(operationSnapshot);
      } else {
        const sanitized = sanitizedExternalSecret(currentActive,
          existingOriginal?.activeSecret?.original ?? null, nodesBefore);
        newCycleSnapshot = this.host.snapshot(normalized.v1Url, sanitized);
        operationSnapshot = this.host.snapshot(normalized.v1Url, currentActive);
        if (activeBefore && existingOriginal) {
          txOriginalSnapshot = existingOriginal;
        } else {
          txOriginalSnapshot = cloneJson(newCycleSnapshot);
          originalWasNewCycle = true;
        }
      }
      const targetNodeId = existing ? existing.id : newIdentifier();
      const targetOperation: BindingOperation = existing ? 'update_credentials' : 'activate';
      const txId = newIdentifier();
      let tx: BindingRecord = {
        ...emptyBinding(txId, op.seq),
        stage: 'PREPARED',
        operation: targetOperation,
        targetNodeId,
        targetV1Url: normalized.v1Url,
        originalSnapshot: cloneJson(txOriginalSnapshot),
        operationSnapshot: cloneJson(operationSnapshot),
        previousBinding,
        prevSecretIdsBefore: list.map(s => s.id),
        instanceId: normalized.instanceId,
      };
      const routeBefore = this.captureCurrentRoute(currentActive);
      await op.prepareTx(tx);
      op.check();
      const forbiddenValues: readonly string[] = [normalized.secret, normalized.uiToken];
      return this.host.withConnectionValidationSuspended('agy-tt-bind', async () => {
        await this.verifyPreparedRoute(op, routeBefore, signal);
        try {
            op.idle();
            signal?.throwIfAborted();
            this.host.applyConnection(operationSnapshot);
            const staged = await op.stageKey(tx, normalized.v1ApiKey, forbiddenValues, existing?.bridgeSecretId ?? null);
            const stagedId = staged.id;
            this.host.syncBridgeProfileSecret(normalized.v1Url, stagedId);
            tx = { ...tx, stage: 'SECRET_STAGED', stagedSecretId: stagedId };
            if (originalWasNewCycle && tx.originalSnapshot) {
              tx.originalSnapshot = {
                ...tx.originalSnapshot,
                activeSecret: { ...tx.originalSnapshot.activeSecret, applied: stagedId },
              };
            }
            await op.saveTx(tx);
            tx = { ...tx, stage: 'AWAITING_APPROVAL' };
            await op.saveTx(tx);
            op.idle();
            const probe = await op.wait(this.host.probeChatCompletionsStatus({
              customUrl: normalized.v1Url, expectedV1Url: normalized.v1Url, secretId: stagedId, timeoutMs, signal,
            }));
            op.check();
            if (!probe.ok) throw new Error('Approval failed: ' + probe.reason);
            if (!await op.owns(normalized.v1Url, stagedId)) throw new Error('User switched connection');
            op.idle();
            signal?.throwIfAborted();
            tx = { ...tx, stage: 'COMMITTING' };
            await op.saveTx(tx);
            if (!await op.owns(normalized.v1Url, stagedId)) throw new Error('User switched connection');
            op.idle();
            signal?.throwIfAborted();
            const nodeRecord = buildNode(targetNodeId, stagedId);
            const nodesAfter = existing
              ? nodesBefore.map(n => n.id === existing.id ? nodeRecord : n)
              : [...nodesBefore, nodeRecord];
            const oldSecretId = existing?.bridgeSecretId ?? null;
            const pendingDelete = oldSecretId && oldSecretId !== stagedId &&
              !nodesAfter.some(n => n.id !== targetNodeId && n.bridgeSecretId === oldSecretId)
              ? oldSecretId : null;
            const finalOriginal = previousBinding
              ? cloneJson(txOriginalSnapshot)
              : (newCycleSnapshot ? cloneJson(newCycleSnapshot) : cloneJson(txOriginalSnapshot));
            if (!previousBinding && finalOriginal.activeSecret) {
              finalOriginal.activeSecret = { ...finalOriginal.activeSecret, applied: stagedId };
            }
            const bound: BindingRecord = {
              ...emptyBinding(txId, op.seq),
              stage: 'BOUND', operation: targetOperation,
              targetNodeId, targetV1Url: normalized.v1Url,
              originalSnapshot: finalOriginal, operationSnapshot: null, previousBinding: null,
              bridgeSecretId: stagedId, stagedSecretId: null, pendingDeleteSecretId: pendingDelete,
              prevSecretIdsBefore: tx.prevSecretIdsBefore, instanceId: normalized.instanceId,
            };
            const boundStore: TtExtensionStoreV2 = {
              schemaVersion: 2, nodes: nodesAfter, activeNodeId: targetNodeId, binding: bound,
            };
            await op.saveStore(boundStore);
          } catch (error) {
            op.check();
            if (error instanceof UnsafeCleanup) await op.recovery(tx, error);
            else await op.rollbackCredential(tx);
            throw error;
          }
        op.check();
        const owned = await op.finishBound(op.current!);
        op.check();
        const liveStore = cloneJson(op.expectedStore!);
        const liveNode = liveStore.nodes.find(n => n.id === targetNodeId);
        if (!liveNode) throw new Error('Committed node record missing');
        const tokenResult = saveToken(targetNodeId);
        const result: AddAndActivateResult = {
          store: liveStore,
          record: cloneJson(liveStore.binding),
          node: cloneJson(liveNode),
          owned,
          tokenStored: tokenResult.stored,
        };
        if (tokenResult.error) result.tokenError = tokenResult.error;
        return result;
      });
    });
  }

  switchNode(nodeId: string, options: NodeOperationOptions = {}) {
    return this.exclusive<SwitchNodeResult>(async (op, before) => {
      op.idle();
      if (before.kind === 'legacy') {
        throw new TtBindingError('MIGRATION_REQUIRED', '旧版配对记录尚未迁移，请先执行启动恢复。');
      }
      if (before.kind === 'unsupported') {
        throw new TtBindingError('UNSUPPORTED_SCHEMA', '绑定记录版本不兼容。');
      }
      const storeBefore = before.kind === 'v2' ? before.store : null;
      this.assertReadyForOperation(storeBefore);
      if (!storeBefore) throw new TtBindingError('NODE_NOT_FOUND', '目标节点不存在。');
      const nodesBefore = cloneJson(storeBefore.nodes);
      const activeBefore = storeBefore.activeNodeId;
      const target = nodesBefore.find(n => n.id === nodeId);
      if (!target) throw new TtBindingError('NODE_NOT_FOUND', '目标节点不存在。');
      const list = await op.read();
      op.idle();
      options.signal?.throwIfAborted();
      if (!list.some(s => s.id === target.bridgeSecretId)) {
        throw new TtBindingError('SECRET_MISSING', '目标节点的 Bridge 密钥已从 TT 密钥管理中被删除，请重新粘贴配对串以重新配对。');
      }
      this.requireMatchingNodeToken(target);
      const currentActive = active(list);
      const ownedNode = currentActive
        ? nodesBefore.find(n => n.bridgeSecretId === currentActive && this.host.ownsConnection(n.v1Url)) ?? null
        : null;
      const existingOriginal = storeBefore.binding.originalSnapshot;
      const previousBinding = ownedNode ? previousBindingOf(ownedNode) : null;
      let txOriginalSnapshot: OriginalHostSnapshot;
      let operationSnapshot: OriginalHostSnapshot;
      let newCycleSnapshot: OriginalHostSnapshot | null = null;
      if (ownedNode) {
        operationSnapshot = this.host.snapshot(target.v1Url, currentActive);
        txOriginalSnapshot = existingOriginal ?? cloneJson(operationSnapshot);
      } else {
        const sanitized = sanitizedExternalSecret(currentActive,
          existingOriginal?.activeSecret?.original ?? null, nodesBefore);
        newCycleSnapshot = this.host.snapshot(target.v1Url, sanitized);
        operationSnapshot = this.host.snapshot(target.v1Url, currentActive);
        txOriginalSnapshot = activeBefore && existingOriginal ? existingOriginal : cloneJson(newCycleSnapshot);
      }
      const txId = newIdentifier();
      let tx: BindingRecord = {
        ...emptyBinding(txId, op.seq),
        stage: 'PREPARED', operation: 'switch',
        targetNodeId: target.id, targetV1Url: target.v1Url,
        originalSnapshot: cloneJson(txOriginalSnapshot),
        operationSnapshot: cloneJson(operationSnapshot),
        previousBinding,
        stagedSecretId: target.bridgeSecretId,
        prevSecretIdsBefore: list.map(s => s.id),
        instanceId: target.instanceId,
      };
      const routeBefore = this.captureCurrentRoute(currentActive);
      await op.prepareTx(tx);
      op.check();
      return this.host.withConnectionValidationSuspended('agy-tt-switch', async () => {
        await this.verifyPreparedRoute(op, routeBefore, options.signal);
        try {
          op.idle();
          options.signal?.throwIfAborted();
          this.host.applyConnection(operationSnapshot);
          this.host.syncBridgeProfileSecret(target.v1Url, target.bridgeSecretId);
          op.idle();
          const rotated = await op.wait(this.host.rotateCustomSecret(target.bridgeSecretId));
          op.check();
          if (active(rotated) !== target.bridgeSecretId) throw new Error('Secret rotation failed');
          tx = { ...tx, stage: 'SECRET_STAGED', stagedSecretId: target.bridgeSecretId };
          await op.saveTx(tx);
          tx = { ...tx, stage: 'AWAITING_APPROVAL' };
          await op.saveTx(tx);
          op.idle();
          const probe = await op.wait(this.host.probeChatCompletionsStatus({
            customUrl: target.v1Url, expectedV1Url: target.v1Url, secretId: target.bridgeSecretId,
            timeoutMs: options.timeoutMs, signal: options.signal,
          }));
          op.check();
          if (!probe.ok) throw new Error('Approval failed: ' + probe.reason);
          if (!await op.owns(target.v1Url, target.bridgeSecretId)) throw new Error('User switched connection');
          op.idle();
          options.signal?.throwIfAborted();
          tx = { ...tx, stage: 'COMMITTING' };
          await op.saveTx(tx);
          if (!await op.owns(target.v1Url, target.bridgeSecretId)) throw new Error('User switched connection');
          op.idle();
          options.signal?.throwIfAborted();
          const finalOriginal = previousBinding
            ? cloneJson(txOriginalSnapshot)
            : (newCycleSnapshot ? cloneJson(newCycleSnapshot) : cloneJson(txOriginalSnapshot));
          if (!previousBinding && finalOriginal.activeSecret) {
            finalOriginal.activeSecret = { ...finalOriginal.activeSecret, applied: target.bridgeSecretId };
          }
          const bound: BindingRecord = {
            ...emptyBinding(txId, op.seq),
            stage: 'BOUND', operation: 'switch',
            targetNodeId: target.id, targetV1Url: target.v1Url,
            originalSnapshot: finalOriginal, operationSnapshot: null, previousBinding: null,
            bridgeSecretId: target.bridgeSecretId, stagedSecretId: null, pendingDeleteSecretId: null,
            prevSecretIdsBefore: tx.prevSecretIdsBefore, instanceId: target.instanceId,
          };
          const boundStore: TtExtensionStoreV2 = {
            schemaVersion: 2, nodes: nodesBefore, activeNodeId: target.id, binding: bound,
          };
          await op.saveStore(boundStore);
        } catch (error) {
          op.check();
          if (error instanceof UnsafeCleanup) await op.recovery(tx, error);
          else await op.rollbackSwitch(tx);
          throw error;
        }
        op.check();
        const owned = await op.finishBound(op.current!);
        op.check();
        const liveStore = cloneJson(op.expectedStore!);
        const liveNode = liveStore.nodes.find(n => n.id === target.id) ?? target;
        return { store: liveStore, record: cloneJson(liveStore.binding), node: cloneJson(liveNode), owned };
      });
    });
  }

  reattachActiveNode(options: NodeOperationOptions = {}) {
    return this.exclusive<SwitchNodeResult>(async (op, before) => {
      op.idle();
      if (before.kind === 'legacy') {
        throw new TtBindingError('MIGRATION_REQUIRED', '旧版配对记录尚未迁移，请先执行启动恢复。');
      }
      if (before.kind === 'unsupported') {
        throw new TtBindingError('UNSUPPORTED_SCHEMA', '绑定记录版本不兼容。');
      }
      const storeBefore = before.kind === 'v2' ? before.store : null;
      this.assertReadyForOperation(storeBefore);
      if (!storeBefore || !storeBefore.activeNodeId) {
        throw new TtBindingError('ACTIVE_NODE_MISSING', '没有可重新接入的活跃节点，请先添加并启用节点。');
      }
      const nodesBefore = cloneJson(storeBefore.nodes);
      const activeBefore = storeBefore.activeNodeId;
      const target = nodesBefore.find(n => n.id === activeBefore);
      if (!target) throw new TtBindingError('ACTIVE_NODE_MISSING', '活跃节点记录不存在，请重新添加节点。');
      const list = await op.read();
      op.idle();
      options.signal?.throwIfAborted();
      if (!list.some(s => s.id === target.bridgeSecretId)) {
        throw new TtBindingError('SECRET_MISSING', '该节点的 Bridge 密钥已从 TT 密钥管理中被删除，请重新粘贴配对串进行配对。');
      }
      this.requireMatchingNodeToken(target);
      const currentActive = active(list);
      const ownedNode = currentActive
        ? nodesBefore.find(n => n.bridgeSecretId === currentActive && this.host.ownsConnection(n.v1Url)) ?? null
        : null;
      const existingOriginal = storeBefore.binding.originalSnapshot;
      const previousBinding = ownedNode ? previousBindingOf(ownedNode) : null;
      let txOriginalSnapshot: OriginalHostSnapshot;
      let operationSnapshot: OriginalHostSnapshot;
      let newCycleSnapshot: OriginalHostSnapshot | null = null;
      if (ownedNode) {
        operationSnapshot = this.host.snapshot(target.v1Url, currentActive);
        txOriginalSnapshot = existingOriginal ?? cloneJson(operationSnapshot);
      } else {
        const sanitized = sanitizedExternalSecret(currentActive,
          existingOriginal?.activeSecret?.original ?? null, nodesBefore);
        newCycleSnapshot = this.host.snapshot(target.v1Url, sanitized);
        operationSnapshot = this.host.snapshot(target.v1Url, currentActive);
        txOriginalSnapshot = activeBefore && existingOriginal ? existingOriginal : cloneJson(newCycleSnapshot);
      }
      const txId = newIdentifier();
      let tx: BindingRecord = {
        ...emptyBinding(txId, op.seq),
        stage: 'PREPARED', operation: 'reattach',
        targetNodeId: target.id, targetV1Url: target.v1Url,
        originalSnapshot: cloneJson(txOriginalSnapshot),
        operationSnapshot: cloneJson(operationSnapshot),
        previousBinding,
        stagedSecretId: target.bridgeSecretId,
        prevSecretIdsBefore: list.map(s => s.id),
        instanceId: target.instanceId,
      };
      const routeBefore = this.captureCurrentRoute(currentActive);
      await op.prepareTx(tx);
      op.check();
      return this.host.withConnectionValidationSuspended('agy-tt-reattach', async () => {
        await this.verifyPreparedRoute(op, routeBefore, options.signal);
        try {
          op.idle();
          options.signal?.throwIfAborted();
          this.host.applyConnection(operationSnapshot);
          this.host.syncBridgeProfileSecret(target.v1Url, target.bridgeSecretId);
          op.idle();
          const rotated = await op.wait(this.host.rotateCustomSecret(target.bridgeSecretId));
          op.check();
          if (active(rotated) !== target.bridgeSecretId) throw new Error('Secret rotation failed');
          tx = { ...tx, stage: 'SECRET_STAGED', stagedSecretId: target.bridgeSecretId };
          await op.saveTx(tx);
          tx = { ...tx, stage: 'AWAITING_APPROVAL' };
          await op.saveTx(tx);
          op.idle();
          const probe = await op.wait(this.host.probeChatCompletionsStatus({
            customUrl: target.v1Url, expectedV1Url: target.v1Url, secretId: target.bridgeSecretId,
            timeoutMs: options.timeoutMs, signal: options.signal,
          }));
          op.check();
          if (!probe.ok) throw new Error('Approval failed: ' + probe.reason);
          if (!await op.owns(target.v1Url, target.bridgeSecretId)) throw new Error('User switched connection');
          op.idle();
          options.signal?.throwIfAborted();
          tx = { ...tx, stage: 'COMMITTING' };
          await op.saveTx(tx);
          if (!await op.owns(target.v1Url, target.bridgeSecretId)) throw new Error('User switched connection');
          op.idle();
          options.signal?.throwIfAborted();
          const finalOriginal = previousBinding
            ? cloneJson(txOriginalSnapshot)
            : (newCycleSnapshot ? cloneJson(newCycleSnapshot) : cloneJson(txOriginalSnapshot));
          if (!previousBinding && finalOriginal.activeSecret) {
            finalOriginal.activeSecret = { ...finalOriginal.activeSecret, applied: target.bridgeSecretId };
          }
          const bound: BindingRecord = {
            ...emptyBinding(txId, op.seq),
            stage: 'BOUND', operation: 'reattach',
            targetNodeId: target.id, targetV1Url: target.v1Url,
            originalSnapshot: finalOriginal, operationSnapshot: null, previousBinding: null,
            bridgeSecretId: target.bridgeSecretId, stagedSecretId: null, pendingDeleteSecretId: null,
            prevSecretIdsBefore: tx.prevSecretIdsBefore, instanceId: target.instanceId,
          };
          const boundStore: TtExtensionStoreV2 = {
            schemaVersion: 2, nodes: nodesBefore, activeNodeId: target.id, binding: bound,
          };
          await op.saveStore(boundStore);
        } catch (error) {
          op.check();
          if (error instanceof UnsafeCleanup) await op.recovery(tx, error);
          else await op.rollbackSwitch(tx);
          throw error;
        }
        op.check();
        const owned = await op.finishBound(op.current!);
        op.check();
        const liveStore = cloneJson(op.expectedStore!);
        const liveNode = liveStore.nodes.find(n => n.id === target.id) ?? target;
        return { store: liveStore, record: cloneJson(liveStore.binding), node: cloneJson(liveNode), owned };
      });
    });
  }

  private buildInactiveDeleteResult(op: Operation, tx: BindingRecord, storeBefore: TtExtensionStoreV2,
    nodesAfter: TtNodeRecord[]): TtExtensionStoreV2 {
    const deletingActive = storeBefore.activeNodeId === tx.targetNodeId;
    if (deletingActive || !storeBefore.activeNodeId) this.host.removeBridgeProfile();
    if (deletingActive) {
      return {
        schemaVersion: 2, nodes: nodesAfter, activeNodeId: null,
        binding: emptyBinding(tx.txId, op.seq),
      };
    }
    if (tx.previousBinding) {
      const prev = tx.previousBinding;
      const binding: BindingRecord = {
        ...emptyBinding(tx.txId, op.seq),
        stage: 'BOUND',
        targetNodeId: prev.nodeId, targetV1Url: prev.v1Url,
        originalSnapshot: tx.originalSnapshot ? cloneJson(tx.originalSnapshot) : null,
        bridgeSecretId: prev.bridgeSecretId, instanceId: prev.instanceId,
      };
      return { schemaVersion: 2, nodes: nodesAfter, activeNodeId: prev.nodeId, binding };
    }
    const keepActive = storeBefore.activeNodeId && nodesAfter.some(n => n.id === storeBefore.activeNodeId)
      ? storeBefore.activeNodeId : null;
    return {
      schemaVersion: 2, nodes: nodesAfter, activeNodeId: keepActive,
      binding: emptyBinding(tx.txId, op.seq),
    };
  }

  /**
   * Serialized metadata-only update (name / note) for an existing node.
   * Never touches Connection Profile, Custom API settings, or Secrets.
   */
  updateNodeMetadata(nodeId: string, patch: UpdateNodeMetadataInput): Promise<UpdateNodeMetadataResult> {
    return this.exclusive<UpdateNodeMetadataResult>(async (op, before) => {
      if (before.kind === 'legacy') {
        throw new TtBindingError('MIGRATION_REQUIRED', '旧版配对记录尚未迁移，请先执行启动恢复。');
      }
      if (before.kind === 'unsupported') {
        throw new TtBindingError('UNSUPPORTED_SCHEMA', '绑定记录版本不兼容。');
      }
      const storeBefore = before.kind === 'v2' ? before.store : null;
      if (!storeBefore) throw new TtBindingError('NODE_NOT_FOUND', '目标节点不存在。');
      const nodesBefore = cloneJson(storeBefore.nodes);
      const index = nodesBefore.findIndex(n => n.id === nodeId);
      if (index < 0) throw new TtBindingError('NODE_NOT_FOUND', '目标节点不存在。');
      const target = cloneJson(nodesBefore[index]!);
      if (patch.name !== undefined) {
        const nextName = typeof patch.name === 'string' ? patch.name.trim() : '';
        if (!nextName || nextName.length > 48) {
          throw new TtBindingError('INVALID_PAIRING', '节点名称不能为空且不能超过 48 个字符。');
        }
        target.name = nextName;
      }
      if (patch.note !== undefined) {
        const nextNote = typeof patch.note === 'string' ? patch.note.trim().slice(0, 200) : '';
        if (nextNote) target.note = nextNote;
        else delete target.note;
      }
      target.updatedAt = Date.now();
      nodesBefore[index] = target;
      const nextStore: TtExtensionStoreV2 = {
        ...cloneJson(storeBefore),
        nodes: nodesBefore,
      };
      await op.prepareRaw(nextStore);
      op.check();
      const liveStore = cloneJson(op.expectedStore!);
      const liveNode = liveStore.nodes.find(n => n.id === nodeId) ?? target;
      return { store: liveStore, node: cloneJson(liveNode) };
    });
  }

  deleteNode(nodeId: string) {
    return this.exclusive<DeleteNodeResult>(async (op, before) => {
      op.idle();
      if (before.kind === 'legacy') {
        throw new TtBindingError('MIGRATION_REQUIRED', '旧版配对记录尚未迁移，请先执行启动恢复。');
      }
      if (before.kind === 'unsupported') {
        throw new TtBindingError('UNSUPPORTED_SCHEMA', '绑定记录版本不兼容。');
      }
      const storeBefore = before.kind === 'v2' ? before.store : null;
      if (!storeBefore) throw new TtBindingError('NODE_NOT_FOUND', '目标节点不存在。');
      if (storeBefore.binding.stage === 'RECOVERY_REQUIRED' ||
          (storeBefore.binding.stage !== 'UNBOUND' && storeBefore.binding.stage !== 'BOUND')) {
        throw new TtBindingError('RECOVERY_REQUIRED', '存在未恢复的绑定事务，请先执行一键重试恢复。');
      }
      if (storeBefore.binding.pendingDeleteSecretId) {
        throw new TtBindingError('RECOVERY_REQUIRED', '存在待清理的旧密钥，请先执行启动恢复。');
      }
      const nodesBefore = cloneJson(storeBefore.nodes);
      const target = nodesBefore.find(n => n.id === nodeId);
      if (!target) throw new TtBindingError('NODE_NOT_FOUND', '目标节点不存在。');
      const list = await op.read();
      op.idle();
      const route = this.host.readCurrentRoute(target.v1Url, target.bridgeSecretId);
      const routeOwned = route.matchesTarget;
      const txId = newIdentifier();
      if (routeOwned) {
        if (!storeBefore.binding.originalSnapshot) {
          throw new TtBindingError('RECOVERY_REQUIRED', '缺少初始配置快照，无法无损还原当前节点。');
        }
        let tx: BindingRecord = {
          ...emptyBinding(txId, op.seq),
          stage: 'ROLLING_BACK', operation: 'delete',
          targetNodeId: target.id, targetV1Url: target.v1Url,
          originalSnapshot: cloneJson(storeBefore.binding.originalSnapshot),
          operationSnapshot: null, previousBinding: null,
          bridgeSecretId: target.bridgeSecretId, stagedSecretId: null, pendingDeleteSecretId: null,
          prevSecretIdsBefore: list.map(s => s.id), instanceId: target.instanceId,
        };
        await op.prepareTx(tx);
        op.check();
        await this.host.withConnectionValidationSuspended('agy-tt-delete', async () => {
          try {
            op.idle();
            const restore = tx.originalSnapshot?.activeSecret?.original ?? null;
            await op.remove(target.bridgeSecretId, restore);
            op.idle();
            this.host.restoreConnection(deriveRestoreSnapshot(tx.originalSnapshot!, target.v1Url));
            const nodesAfter = nodesBefore.filter(n => n.id !== target.id);
            this.host.removeBridgeProfile();
            const finalBinding = emptyBinding(txId, op.seq);
            await op.saveStore({
              schemaVersion: 2, nodes: nodesAfter, activeNodeId: null, binding: finalBinding,
            });
          } catch (error) {
            op.check();
            await op.recovery(tx, error);
            throw error;
          }
        });
      } else {
        const deletingActive = storeBefore.activeNodeId === target.id;
        let previousBinding: PreviousBinding | null = null;
        if (!deletingActive && storeBefore.binding.stage === 'BOUND' && storeBefore.activeNodeId) {
          const priorNode = nodesBefore.find(n => n.id === storeBefore.activeNodeId && n.id !== target.id);
          if (priorNode) previousBinding = previousBindingOf(priorNode);
        }
        const tx: BindingRecord = {
          ...emptyBinding(txId, op.seq),
          stage: 'ROLLING_BACK', operation: 'delete',
          targetNodeId: target.id, targetV1Url: target.v1Url,
          originalSnapshot: storeBefore.binding.originalSnapshot
            ? cloneJson(storeBefore.binding.originalSnapshot) : null,
          operationSnapshot: null, previousBinding,
          bridgeSecretId: null, stagedSecretId: null, pendingDeleteSecretId: target.bridgeSecretId,
          prevSecretIdsBefore: list.map(s => s.id), instanceId: target.instanceId,
        };
        await op.prepareTx(tx);
        op.check();
        await this.host.withConnectionValidationSuspended('agy-tt-delete', async () => {
          try {
            op.idle();
            await op.remove(target.bridgeSecretId, null);
            op.idle();
            const nodesAfter = nodesBefore.filter(n => n.id !== target.id);
            const finalStore = this.buildInactiveDeleteResult(op, tx, storeBefore, nodesAfter);
            await op.saveStore(finalStore);
          } catch (error) {
            op.check();
            await op.recovery(tx, error);
            throw error;
          }
        });
      }
      op.check();
      const liveStore = cloneJson(op.expectedStore!);
      const tokenRemoved = tryDeleteNodeToken(nodeId, this.options.storage);
      return {
        store: liveStore,
        record: cloneJson(liveStore.binding),
        deletedNodeId: nodeId,
        activeNodeId: liveStore.activeNodeId,
        tokenRemoved,
      };
    });
  }

  reconcileStartup(signal?: AbortSignal) { return this.reconcile(false, signal); }
  retryRecovery(signal?: AbortSignal) { return this.reconcile(true, signal); }

  private clearNodeTokenIfMatches(nodeId: string, expectedUiToken: string): void {
    try {
      const current = readNodeToken(nodeId, this.options.storage);
      if (current && !current.legacyToken && current.clientId === this.options.clientId && current.uiToken === expectedUiToken) {
        deleteNodeToken(nodeId, this.options.storage);
      }
    } catch { /* Token cleanup must never throw during reconciliation. */ }
  }

  private reconcile(retry: boolean, signal?: AbortSignal): Promise<ReconcileResult> {
    return this.exclusive<ReconcileResult>(async (op, before) => {
      signal?.throwIfAborted();
      if (before.kind === 'none') return { status: 'unbound' };
      if (before.kind === 'unsupported') return { status: 'unsupported_schema' };
      if (before.kind === 'legacy') return this.reconcileLegacy(op, before.record, retry, signal);

      let store: TtExtensionStoreV2 = cloneJson(before.store);
      let binding = store.binding;
      if (binding.stage === 'UNBOUND') return { status: 'unbound' };
      if (binding.stage === 'RECOVERY_REQUIRED' && !retry) return { status: 'recovery_required' };

      if (binding.stage === 'RECOVERY_REQUIRED' && retry && binding.recoveryMode === 'cleanup_only') {
        const cleanupNode = binding.targetNodeId
          ? store.nodes.find(n => n.id === binding.targetNodeId) : undefined;
        if (!cleanupNode || store.activeNodeId !== cleanupNode.id || !binding.pendingDeleteSecretId) {
          return { status: 'recovery_required' };
        }
        signal?.throwIfAborted();
        const outcome = await this.tryCleanupPendingSecret(op, cleanupNode, binding, signal);
        if (!outcome.ok) return { status: 'recovery_required' };
        store = cloneJson(outcome.store);
        binding = store.binding;
      }

      // Compatibility recovery: a durable BOUND commit with pending cleanup persisted as COMMITTING.
      if (binding.stage === 'COMMITTING' && binding.pendingDeleteSecretId && binding.targetNodeId) {
        const node = store.nodes.find(n => n.id === binding.targetNodeId);
        if (node && store.activeNodeId === node.id) {
          signal?.throwIfAborted();
          const list = await op.read();
          signal?.throwIfAborted();
          const promoted: BindingRecord = {
            ...cloneJson(binding), stage: 'BOUND', opSeq: op.seq,
            targetV1Url: node.v1Url, bridgeSecretId: node.bridgeSecretId,
            stagedSecretId: null, previousBinding: null, operationSnapshot: null,
            instanceId: node.instanceId,
          };
          await op.saveStore({ ...store, binding: promoted });
          store = cloneJson(op.expectedStore!);
          binding = store.binding;
          if (!this.host.ownsConnection(node.v1Url) || active(list) !== node.bridgeSecretId) {
            signal?.throwIfAborted();
            const outcome = await this.tryCleanupPendingSecret(op, node, binding, signal);
            if (!outcome.ok) return { status: 'recovery_required' };
            return { status: 'external_api', activeNodeId: node.id };
          }
        }
      }

      if (binding.stage !== 'BOUND') {
        signal?.throwIfAborted();
        if (binding.operation === 'delete') {
          if (binding.bridgeSecretId) {
            await this.host.withConnectionValidationSuspended('agy-tt-recover', async () => {
              signal?.throwIfAborted();
              await op.recoverDeleteActive(binding);
            });
            if (op.expectedStore?.binding.stage === 'UNBOUND' && binding.targetNodeId) {
              tryDeleteNodeToken(binding.targetNodeId, this.options.storage);
            }
          } else {
            await this.host.withConnectionValidationSuspended('agy-tt-recover', async () => {
              try {
                signal?.throwIfAborted();
                op.idle();
                if (binding.pendingDeleteSecretId) await op.remove(binding.pendingDeleteSecretId, null);
                op.idle();
                const nodesAfter = store.nodes.filter(n => n.id !== binding.targetNodeId);
                const finalStore = this.buildInactiveDeleteResult(op, binding, store, nodesAfter);
                await op.saveStore(finalStore);
                tryDeleteNodeToken(binding.targetNodeId!, this.options.storage);
              } catch (error) {
                if (signal?.aborted) throw error;
                op.check();
                await op.recovery(binding, error);
              }
            });
          }
        } else if (binding.operation === 'switch' || binding.operation === 'reattach') {
          await this.host.withConnectionValidationSuspended('agy-tt-recover', async () => {
            signal?.throwIfAborted();
            await op.rollbackSwitch(binding);
          });
        } else {
          await this.host.withConnectionValidationSuspended('agy-tt-recover', async () => {
            signal?.throwIfAborted();
            await op.rollbackCredential(binding);
          });
        }
        const recoveredStore = op.expectedStore;
        const recoveredBinding = recoveredStore?.binding;
        if (!recoveredStore || !recoveredBinding) return { status: 'recovery_required' };
        if (recoveredBinding.stage === 'RECOVERY_REQUIRED') return { status: 'recovery_required' };
        if (recoveredBinding.stage === 'UNBOUND') return { status: 'unbound' };
        if (recoveredBinding.stage !== 'BOUND') return { status: 'recovery_required' };
        store = cloneJson(recoveredStore);
        binding = store.binding;
      }

      const activeNodeId = store.activeNodeId;
      if (!activeNodeId) return { status: 'recovery_required' };
      const node = store.nodes.find(n => n.id === activeNodeId);
      if (!node) return { status: 'recovery_required' };

      signal?.throwIfAborted();
      await op.read();
      signal?.throwIfAborted();
      // op.read refreshed secret_state through readCustomSecrets.
      const route = this.host.readCurrentRoute(node.v1Url, node.bridgeSecretId);
      if (!route.matchesTarget) {
        if (binding.pendingDeleteSecretId) {
          signal?.throwIfAborted();
          const outcome = await this.tryCleanupPendingSecret(op, node, binding, signal);
          if (!outcome.ok) return { status: 'recovery_required' };
          store = cloneJson(outcome.store);
          binding = store.binding;
        }
        return { status: 'external_api', activeNodeId: node.id };
      }

      // 存量旧版绑定平滑迁移：将历史占位名 antigravity-bridge 升级为 antigravity-gemini，
      // 修正 TauriTavern 预设界面分词器回退问题，同时不触碰非桥接/外部配置。
      if (this.host.migrateLegacyBridgeModel(node.v1Url) || this.host.hasPendingLegacyBridgeModelPersist(node.v1Url)) {
        try {
          await this.host.withConnectionValidationSuspended('agy-tt-migrate-model', async () => {
            signal?.throwIfAborted();
            const saved = await this.host.saveSettings();
            if (saved === true) this.host.markLegacyBridgeModelPersisted(node.v1Url);
          });
        } catch {
          /* Best-effort persistence for legacy bridge model migration. */
        }
        signal?.throwIfAborted();
      }

      if (binding.pendingDeleteSecretId) {
        signal?.throwIfAborted();
        const owned = await this.host.withConnectionValidationSuspended('agy-tt-cleanup', async () => {
          signal?.throwIfAborted();
          return op.finishBound(binding);
        });
        op.check();
        signal?.throwIfAborted();
        if (!owned) {
          await op.read();
          signal?.throwIfAborted();
          const refreshed = this.host.readCurrentRoute(node.v1Url, node.bridgeSecretId);
          if (!refreshed.matchesTarget) {
            if (binding.pendingDeleteSecretId) {
              signal?.throwIfAborted();
              const outcome = await this.tryCleanupPendingSecret(op, node, binding, signal);
              if (!outcome.ok) return { status: 'recovery_required' };
            }
            return { status: 'external_api', activeNodeId: node.id };
          }
        }
        const latestStore = op.expectedStore;
        if (latestStore) {
          store = cloneJson(latestStore);
          binding = store.binding;
        }
      }

      const token = readNodeToken(node.id, this.options.storage);
      if (!token) return { status: 'token_missing' };
      const issue = validateStoredNodeToken(token, { ...node, clientId: this.options.clientId });
      if (issue) return { status: issue };
      const clientId = token.clientId;

      signal?.throwIfAborted();
      const client = new TtNodeClient({
        endpoint: node.endpoint,
        uiToken: token.uiToken,
        ...(clientId ? { clientId } : {}),
        fetchImpl: this.options.fetchImpl,
        onUnauthorized: this.options.onUnauthorized,
        ...(this.options.defaultTimeoutMs !== undefined
          ? { defaultTimeoutMs: this.options.defaultTimeoutMs } : {}),
      });
      let healthVerified = false;
      try {
        const health = await op.wait(client.getHealth(signal));
        op.check();
        if (health.instanceId !== node.instanceId) return { status: 'instance_mismatch' };
        healthVerified = true;
        const status = await op.wait(client.getStatus(undefined, signal));
        op.check();
        if (status.instanceId !== node.instanceId) return { status: 'instance_mismatch' };
      } catch (error) {
        op.check();
        if (!(error instanceof ExternalBridgeError)) throw error;
        if (error.kind === 'legacy_node') return { status: 'legacy_node' };
        if (error.kind === 'instance_mismatch') return { status: 'instance_mismatch' };
        if (error.kind === 'acp_auth_required') return { status: 'acp_auth_required' };
        if (error.kind === 'unauthorized') {
          if (healthVerified) {
            this.clearNodeTokenIfMatches(node.id, token.uiToken);
            return { status: 'token_invalid' };
          }
          return { status: 'legacy_node' };
        }
        if (error.kind === 'network' || error.kind === 'offline' || error.kind === 'timeout' ||
            error.kind === 'server_error' || error.kind === 'rate_limited' || error.kind === 'busy' ||
            error.kind === 'invalid_response') {
          return { status: 'node_offline' };
        }
        throw error;
      }
      if (!await op.owns(node.v1Url, node.bridgeSecretId)) {
        return { status: 'external_api', activeNodeId: node.id };
      }
      return { status: 'ready' };
    });
  }

  private async finishLegacyMigration(op: Operation, legacy: LegacyBindingRecordV1): Promise<ReconcileResult> {
    const txId = typeof legacy.txId === 'string' && legacy.txId ? legacy.txId : newIdentifier();
    const migrated: TtExtensionStoreV2 = {
      schemaVersion: 2, nodes: [], activeNodeId: null,
      binding: emptyBinding(txId, op.seq),
    };
    await op.saveRaw(migrated);
    tryClearLegacyAuth(this.options.storage);
    return { status: 'unbound' };
  }

  private reconcileLegacy(op: Operation, legacy: LegacyBindingRecordV1, retry: boolean,
    signal?: AbortSignal): Promise<ReconcileResult> {
    if (legacy.stage === 'RECOVERY_REQUIRED' && !retry) return Promise.resolve({ status: 'recovery_required' });
    signal?.throwIfAborted();
    return this.host.withConnectionValidationSuspended('agy-tt-migrate', async () => {
      try {
        signal?.throwIfAborted();
        if (legacy.stage !== 'UNBOUND') {
          await this.cleanupLegacyBinding(op, legacy, signal);
        }
        signal?.throwIfAborted();
        return await this.finishLegacyMigration(op, legacy);
      } catch (error) {
        if (signal?.aborted) throw error;
        op.check();
        await op.recoveryLegacyRecord(legacy, error);
        return { status: 'recovery_required' };
      }
    });
  }

  private async cleanupLegacyBinding(op: Operation, legacy: LegacyBindingRecordV1,
    signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const list = await op.read();
    signal?.throwIfAborted();
    op.idle();
    const oldIds = new Set<string>();
    const labelText = legacyLabel(legacy);
    const prevIds = new Set(Array.isArray(legacy.prevSecretIdsBefore) ? legacy.prevSecretIdsBefore : []);
    const candidates = list.filter(s => !prevIds.has(s.id) && s.label === labelText);
    if (candidates.length > 1) {
      throw new UnsafeCleanup('Multiple new keys match the legacy transaction. Review Custom secrets.');
    }
    if (candidates[0]) oldIds.add(candidates[0].id);
    for (const id of [legacy.bridgeSecretId, legacy.stagedSecretId, legacy.pendingDeleteSecretId,
      legacy.previousBinding?.bridgeSecretId ?? null]) {
      if (typeof id === 'string' && id) oldIds.add(id);
    }
    const originalSnapshot = legacy.originalSnapshot;
    if (!originalSnapshot && (oldIds.size > 0 || legacy.stage === 'BOUND')) {
      throw new UnsafeCleanup('Missing original binding snapshot');
    }
    const oldUrls = new Set<string>();
    const targetUrl = legacyV1Url(legacy.targetPort);
    if (targetUrl) oldUrls.add(targetUrl);
    const previousUrl = legacyV1Url(legacy.previousBinding?.port);
    if (previousUrl) oldUrls.add(previousUrl);
    const snapshotApplied = originalSnapshot?.endpoint?.custom_url?.applied;
    if (typeof snapshotApplied === 'string') oldUrls.add(snapshotApplied);
    let matchedOldUrl: string | null = null;
    for (const candidateUrl of oldUrls) {
      if (this.host.ownsConnection(candidateUrl)) { matchedOldUrl = candidateUrl; break; }
    }
    const ownedOldRoute = matchedOldUrl !== null;
    const restoreSecret = originalSnapshot?.activeSecret?.original ?? null;
    let listNow = list;
    let current = active(listNow);
    for (const id of oldIds) {
      if (id === current) continue;
      if (!listNow.some(s => s.id === id)) continue;
      await op.remove(id, ownedOldRoute ? restoreSecret : null);
      listNow = await op.read();
    }
    listNow = await op.read();
    current = active(listNow);
    if (current && oldIds.has(current)) {
      await op.remove(current, ownedOldRoute ? restoreSecret : null);
    }
    if (ownedOldRoute && originalSnapshot) {
      this.host.restoreConnection(deriveRestoreSnapshot(originalSnapshot, matchedOldUrl));
    }
  }
}
