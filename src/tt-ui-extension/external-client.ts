import {
  classifyEndpointSecurity,
  decodeRemoteNodePairingUri,
  REMOTE_NODE_PAIRING_URI_PREFIX,
  type EndpointSecurityCategory,
  type PairingUriErrorCode,
  type RemoteNodeAgyUpgradeResponse,
  type RemoteNodePairingPayload,
  type RemoteNodeRestartResponse,
  type RemoteNodeUpdateCheckResponse,
  type RemoteNodeUpdateResponse,
} from '../shared/remote-node-protocol';
import type {
  AcpPromptLayersApiPayload,
  AcpPromptLayersChatOverrideRequest,
  AcpPromptLayersConfig,
  PromptLayersScope,
  ToolPromptSyncRequest,
  ToolPromptSyncResponse,
} from '../shared/prompt-layers';
import type {
  AcpAuthStatusResponse,
  AcpAutoRefreshConfig,
  AcpCacheFreshnessInfo,
  AcpContextUsage,
  AcpKeepAliveConfig,
  AcpKeepAliveNowRequest,
  AcpKeepAliveNowResponse,
  AcpLogsClearResponse,
  AcpLogsDebugResponse,
  AcpLogsResponse,
  AcpPreferencesPatch,
  AcpPreferencesResponse,
  AcpPromptsResponse,
  AcpQuotaRefreshResponse,
  AcpSessionPolicy,
  AcpTurnErrorEvent,
  OfficialQuotaSnapshot,
} from '../shared/ui/acp-types';
import type { TtRemoteUsageDeltaRecord } from './tt-usage-store';

export const BRIDGE_MODEL_ID = 'antigravity-gemini';
/** 历史桥接占位模型名（过渡期向下兼容旧节点与升级前本地配置，待旧版存量清零后移除）。 */
export const LEGACY_BRIDGE_MODEL_ID = 'antigravity-bridge';
export const ACCEPTED_BRIDGE_MODEL_IDS = [BRIDGE_MODEL_ID, LEGACY_BRIDGE_MODEL_ID] as const;
export type AcceptedBridgeModelId = (typeof ACCEPTED_BRIDGE_MODEL_IDS)[number];

export const isBridgeModelId = (value: unknown): value is AcceptedBridgeModelId =>
  typeof value === 'string' && (value === BRIDGE_MODEL_ID || value === LEGACY_BRIDGE_MODEL_ID);
export const BRIDGE_V1_PATH = '/tt/v1';
export const TT_BRIDGE_PROTOCOL_VERSION = 1;
export const TT_CLIENT_ID_HEADER_NAME = 'X-Agy-Client-Id';
const DEFAULT_NODE_TIMEOUT_MS = 15_000;
const MAX_INSTANCE_ID_LENGTH = 128;

export const NODE_TOKENS_STORAGE_KEY = 'agy-tavern-bridge-tt:node-tokens';
export const NODE_TOKENS_SCHEMA_VERSION = 2 as const;
export const LEGACY_REMEMBERED_AUTH_KEY = 'agy-tavern-bridge-tt:remembered-auth';

export const isValidBridgeSecretToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export const isValidTtClientIdToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

type Json = Record<string, unknown>;
const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const bool = (v: unknown): v is boolean => typeof v === 'boolean';

const validInstanceId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_INSTANCE_ID_LENGTH &&
  value.trim() === value && !/[\s\u0000-\u001f\u007f]/.test(value);

function containsCredential(instanceId: string, credentials: readonly string[]): boolean {
  return credentials.some(credential =>
    credential.length > 0 && (instanceId === credential || instanceId.includes(credential)));
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/* -------------------------------------------------------------------------- */
/* Strict TT endpoint validation                                               */
/* -------------------------------------------------------------------------- */

export type NodeEndpointErrorCode =
  | 'INVALID_ENDPOINT_URL'
  | 'UNSUPPORTED_ENDPOINT_SCHEME'
  | 'ENDPOINT_CREDENTIALS_FORBIDDEN'
  | 'ENDPOINT_WHITESPACE_OR_CONTROL_FORBIDDEN'
  | 'ENDPOINT_QUERY_OR_HASH_FORBIDDEN'
  | 'ENDPOINT_DOT_SEGMENT_FORBIDDEN'
  | 'ENDPOINT_AMBIGUOUS_AUTHORITY'
  | 'ENDPOINT_SSRF_BLOCKED';

export type NodePairingInputErrorCode = PairingUriErrorCode | NodeEndpointErrorCode;

interface ParsedStrictNodeUrl {
  url: URL;
  endpoint: string;
  pathname: string;
  category: EndpointSecurityCategory;
  requiresInsecureConfirm: boolean;
}

type StrictEndpointResult =
  | { ok: true; info: ParsedStrictNodeUrl }
  | { ok: false; code: NodeEndpointErrorCode; message: string };

const endpointError = (code: NodeEndpointErrorCode, message: string): StrictEndpointResult => ({
  ok: false, code, message,
});

function hasWhitespaceOrControl(value: string): boolean {
  return /[\s\u0000-\u001f\u007f]/.test(value);
}

function decodePathSegment(segment: string): string | null {
  try { return decodeURIComponent(segment); } catch { return null; }
}

function isNumericLikeIpv4Label(label: string): boolean {
  return /^(?:0[xX][0-9a-fA-F]+|\d+)$/.test(label);
}

/**
 * TT-specific strict endpoint parser shared by normalizeNodeEndpoint,
 * buildNodeV1Url, isExactExternalBridgeV1Url and parseNodePairingInput.
 * Rejects query/hash, userinfo, whitespace/control characters, dot segments,
 * ambiguous IPv4/port spellings and SSRF-blocked addresses.
 */
function parseStrictNodeUrl(rawUrl: unknown): StrictEndpointResult {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return endpointError('INVALID_ENDPOINT_URL', '节点地址不能为空。');
  }
  if (hasWhitespaceOrControl(rawUrl)) {
    return endpointError('ENDPOINT_WHITESPACE_OR_CONTROL_FORBIDDEN', '节点地址不能包含空白或控制字符。');
  }
  if (rawUrl.includes('\\')) {
    return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址不能包含反斜杠等歧义字符。');
  }
  if (rawUrl.includes('?') || rawUrl.includes('#')) {
    return endpointError('ENDPOINT_QUERY_OR_HASH_FORBIDDEN', '节点地址不能包含查询参数或片段标记。');
  }
  const schemeSep = rawUrl.indexOf('://');
  if (schemeSep <= 0) {
    return endpointError('INVALID_ENDPOINT_URL', '节点地址格式无效。');
  }
  const rawScheme = rawUrl.slice(0, schemeSep);
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(rawScheme)) {
    return endpointError('INVALID_ENDPOINT_URL', '节点地址格式无效。');
  }
  const lowerScheme = rawScheme.toLowerCase();
  if (lowerScheme !== 'http' && lowerScheme !== 'https') {
    return endpointError('UNSUPPORTED_ENDPOINT_SCHEME', '节点地址仅支持 http:// 或 https://。');
  }
  let url: URL;
  try { url = new URL(rawUrl); } catch {
    return endpointError('INVALID_ENDPOINT_URL', '节点地址格式无效。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return endpointError('UNSUPPORTED_ENDPOINT_SCHEME', '节点地址仅支持 http:// 或 https://。');
  }

  const restAfterScheme = rawUrl.slice(schemeSep + 3);
  const slashIdx = restAfterScheme.indexOf('/');
  const authority = slashIdx === -1 ? restAfterScheme : restAfterScheme.slice(0, slashIdx);
  const rawPath = slashIdx === -1 ? '' : restAfterScheme.slice(slashIdx);
  if (!authority) {
    return endpointError('INVALID_ENDPOINT_URL', '节点地址缺少主机名。');
  }
  if (authority.includes('@') || url.username !== '' || url.password !== '') {
    return endpointError('ENDPOINT_CREDENTIALS_FORBIDDEN', '节点地址不能包含用户名或密码。');
  }

  let rawHost: string;
  let rawPort = '';
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址 IPv6 主机格式无效。');
    rawHost = authority.slice(0, closeIdx + 1);
    const tail = authority.slice(closeIdx + 1);
    if (tail === '') rawPort = '';
    else if (tail.startsWith(':')) rawPort = tail.slice(1);
    else return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址主机与端口格式存在歧义。');
    if (tail.startsWith(':') && rawPort === '') {
      return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址不能使用空端口。');
    }
  } else {
    const colonIdx = authority.lastIndexOf(':');
    if (colonIdx !== -1) {
      if (authority.indexOf(':') !== colonIdx) {
        return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址主机与端口格式存在歧义。');
      }
      rawHost = authority.slice(0, colonIdx);
      rawPort = authority.slice(colonIdx + 1);
      if (rawPort === '') return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址不能使用空端口。');
    } else {
      rawHost = authority;
    }
  }
  if (!rawHost) return endpointError('INVALID_ENDPOINT_URL', '节点地址缺少主机名。');

  if (rawPort !== '') {
    if (!/^[1-9]\d{0,4}$/.test(rawPort) || Number(rawPort) > 65535) {
      return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址端口必须是 1 至 65535 的标准十进制整数。');
    }
  }

  if (rawHost.startsWith('[')) {
    const normalized = url.hostname.toLowerCase();
    if (!normalized.startsWith('[') || normalized !== rawHost.toLowerCase()) {
      return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址 IPv6 写法存在歧义，请使用标准压缩写法。');
    }
  } else {
    const labels = rawHost.split('.');
    if (labels.some(label => label === '') || rawHost.endsWith('.')) {
      return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址主机名格式无效。');
    }
    if (labels.every(isNumericLikeIpv4Label)) {
      const octets = rawHost.split('.');
      if (octets.length !== 4 || octets.some(o => !/^(?:0|[1-9]\d{0,2})$/.test(o) || Number(o) > 255)) {
        return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址 IPv4 请使用标准四段十进制写法。');
      }
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(rawHost) || url.hostname !== rawHost) {
        return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址 IPv4 写法存在歧义。');
      }
    } else {
      if (rawHost.length > 253 || labels.some(label => label.length > 63 ||
          !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) {
        return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址主机名格式无效。');
      }
      if (url.hostname.toLowerCase() !== rawHost.toLowerCase()) {
        return endpointError('ENDPOINT_AMBIGUOUS_AUTHORITY', '节点地址主机名写法存在歧义。');
      }
    }
  }

  // Reject dot segments (including percent-encoded forms) in the raw path.
  const pathToCheck = rawPath || '/';
  for (const segment of pathToCheck.split('/')) {
    if (segment === '') continue;
    const decoded = decodePathSegment(segment);
    if (decoded === null) return endpointError('INVALID_ENDPOINT_URL', '节点地址路径包含无效的百分号编码。');
    if (decoded === '.' || decoded === '..') {
      return endpointError('ENDPOINT_DOT_SEGMENT_FORBIDDEN', '节点地址不能包含点段（. 或 ..）。');
    }
  }

  if (url.search !== '' || url.hash !== '') {
    return endpointError('ENDPOINT_QUERY_OR_HASH_FORBIDDEN', '节点地址不能包含查询参数或片段标记。');
  }

  const security = classifyEndpointSecurity(rawUrl);
  if (!security.ok) {
    if (security.code === 'ENDPOINT_SSRF_BLOCKED') {
      return endpointError('ENDPOINT_SSRF_BLOCKED', '不允许连接 SSRF 阻断地址或元数据服务地址。');
    }
    if (security.code === 'ENDPOINT_CREDENTIALS_FORBIDDEN') {
      return endpointError('ENDPOINT_CREDENTIALS_FORBIDDEN', '节点地址不能包含用户名或密码。');
    }
    if (security.code === 'UNSUPPORTED_ENDPOINT_SCHEME') {
      return endpointError('UNSUPPORTED_ENDPOINT_SCHEME', '节点地址仅支持 http:// 或 https://。');
    }
    return endpointError('INVALID_ENDPOINT_URL', '节点地址格式无效。');
  }

  const serialized = url.toString().replace(/\/+$/, '');
  return {
    ok: true,
    info: {
      url,
      endpoint: serialized,
      pathname: url.pathname,
      category: security.category,
      requiresInsecureConfirm: security.requiresInsecureConfirm,
    },
  };
}

/** Normalize a node base URL, preserving reverse-proxy subpaths and stripping trailing slashes. */
export function normalizeNodeEndpoint(rawUrl: unknown): string | null {
  const parsed = parseStrictNodeUrl(rawUrl);
  return parsed.ok ? parsed.info.endpoint : null;
}

function isValidNodeV1Path(v1Path: unknown): v1Path is string {
  if (typeof v1Path !== 'string' || !v1Path.startsWith('/') || v1Path.startsWith('//')) return false;
  if (hasWhitespaceOrControl(v1Path) || /[?#\\]/.test(v1Path)) return false;
  for (const segment of v1Path.split('/')) {
    if (segment === '') continue;
    const decoded = decodePathSegment(segment);
    if (decoded === null || decoded === '.' || decoded === '..') return false;
  }
  const stripped = v1Path.replace(/\/+$/, '');
  return stripped.length > 1;
}

/** Join a strict node base URL (including any reverse-proxy subpath) with the TT V1 path. */
export function buildNodeV1Url(endpoint: string, v1Path: string = BRIDGE_V1_PATH): string {
  const base = normalizeNodeEndpoint(endpoint);
  if (!base) throw new RangeError('Invalid node endpoint');
  if (!isValidNodeV1Path(v1Path)) throw new RangeError('Invalid V1 path');
  return base + v1Path.replace(/\/+$/, '');
}

/**
 * Exact comparison of an actual host custom_url against the expected node V1 URL.
 * Scheme, authority and pathname must match exactly; query/hash, credentials,
 * dot segments, ambiguous IPv4 and empty-port spellings are rejected.
 */
export function isExactExternalBridgeV1Url(rawUrl: unknown, expectedV1Url: string): boolean {
  if (typeof rawUrl !== 'string' || typeof expectedV1Url !== 'string') return false;
  // Preserve Wave 2A's tolerance for outer whitespace on the host custom_url while
  // still rejecting internal whitespace/control characters in the strict parser.
  const actual = parseStrictNodeUrl(rawUrl.trim());
  const expected = parseStrictNodeUrl(expectedV1Url);
  if (!actual.ok || !expected.ok) return false;
  const a = actual.info.url;
  const e = expected.info.url;
  return a.protocol === e.protocol && a.hostname === e.hostname && a.port === e.port &&
    a.pathname === e.pathname && actual.info.pathname === expected.info.pathname &&
    a.username === '' && a.password === '' && !a.search && !a.hash;
}

/* -------------------------------------------------------------------------- */
/* Pairing URI parsing                                                         */
/* -------------------------------------------------------------------------- */

export interface NodePairingInput {
  name: string;
  endpoint: string;
  secret: string;
  caPem?: string;
  hasCaPem: boolean;
  securityCategory: EndpointSecurityCategory;
  requiresInsecureConfirm: boolean;
  v1Url: string;
}

export type NodePairingParseResult =
  | ({ ok: true } & NodePairingInput)
  | { ok: false; code: NodePairingInputErrorCode; message: string };

function decodeRawPairingJson(rawUri: unknown): Json | null {
  if (typeof rawUri !== 'string') return null;
  const trimmed = rawUri.replace(/\s+/g, '');
  if (!trimmed.startsWith(REMOTE_NODE_PAIRING_URI_PREFIX)) return null;
  const encoded = trimmed.slice(REMOTE_NODE_PAIRING_URI_PREFIX.length);
  if (!encoded || encoded.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') +
    '='.repeat((4 - (encoded.length % 4)) % 4);
  try {
    const binary = globalThis.atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(jsonText);
    return object(parsed) ? parsed : null;
  } catch { return null; }
}

const PAIRING_ERROR_MESSAGES: Record<PairingUriErrorCode, string> = {
  PAIRING_URI_INVALID_PREFIX: '配对串格式无效，必须以 agy-node://v1/ 开头。',
  PAIRING_URI_INVALID_ENCODING: '配对串编码无效，内容可能已损坏或不完整。',
  PAIRING_URI_INVALID_JSON: '配对串内容不是有效的 JSON。',
  PAIRING_URI_UNSUPPORTED_VERSION: '不支持该配对串版本，请升级前端扩展。',
  PAIRING_URI_INVALID_FIELD: '配对串字段缺失或格式不正确。',
  PAIRING_URI_INVALID_ENDPOINT: '配对串中的节点地址无效。',
  PAIRING_URI_INVALID_CA_PEM: '配对串中的 TLS CA 证书格式无效。',
};

/**
 * Decode and strictly validate an `agy-node://v1/...` pairing URI for TT.
 * Returns normalized node metadata plus user-facing Chinese error codes/messages.
 */
export function parseNodePairingInput(rawUri: string): NodePairingParseResult {
  const decoded = decodeRemoteNodePairingUri(rawUri);
  if (!decoded.ok) {
    if (decoded.code === 'PAIRING_URI_INVALID_ENDPOINT') {
      const rawJson = decodeRawPairingJson(rawUri);
      if (rawJson && typeof rawJson.endpoint === 'string') {
        const strictRaw = parseStrictNodeUrl(rawJson.endpoint);
        if (!strictRaw.ok) return { ok: false, code: strictRaw.code, message: strictRaw.message };
      }
    }
    return { ok: false, code: decoded.code, message: PAIRING_ERROR_MESSAGES[decoded.code] };
  }
  const payload: RemoteNodePairingPayload = decoded.payload;
  const rawJson = decodeRawPairingJson(rawUri);
  const rawEndpoint = rawJson && typeof rawJson.endpoint === 'string' ? rawJson.endpoint : payload.endpoint;
  const strictRaw = parseStrictNodeUrl(rawEndpoint);
  if (!strictRaw.ok) return strictRaw;
  const strictNormalized = parseStrictNodeUrl(payload.endpoint);
  if (!strictNormalized.ok) return strictNormalized;
  const endpoint = strictNormalized.info.endpoint;
  const v1Url = buildNodeV1Url(endpoint);
  const security = classifyEndpointSecurity(endpoint);
  if (!security.ok) {
    if (security.code === 'ENDPOINT_SSRF_BLOCKED') {
      return { ok: false, code: 'ENDPOINT_SSRF_BLOCKED', message: '不允许连接 SSRF 阻断地址或元数据服务地址。' };
    }
    return { ok: false, code: 'PAIRING_URI_INVALID_ENDPOINT', message: PAIRING_ERROR_MESSAGES.PAIRING_URI_INVALID_ENDPOINT };
  }
  const result: { ok: true } & NodePairingInput = {
    ok: true,
    name: payload.name,
    endpoint,
    secret: payload.secret,
    hasCaPem: payload.caPem !== undefined,
    securityCategory: security.category,
    requiresInsecureConfirm: security.requiresInsecureConfirm,
    v1Url,
  };
  if (payload.caPem !== undefined) result.caPem = payload.caPem;
  return result;
}

/* -------------------------------------------------------------------------- */
/* Multi-node localStorage token store (schema v2)                            */
/* -------------------------------------------------------------------------- */

export interface StoredNodeToken {
  readonly legacyToken?: true;
  instanceId: string;
  endpoint: string;
  uiToken: string;
  clientId?: string;
}

export interface NodeTokensStoreV2 {
  version: 2;
  tokens: Record<string, StoredNodeToken>;
}

const RESERVED_NODE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const ALLOWED_STORED_TOKEN_KEYS = new Set(['instanceId', 'endpoint', 'uiToken', 'clientId']);

function validNodeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim().length > 0 && !RESERVED_NODE_KEYS.has(value);
}

function validStoredNodeToken(value: unknown): value is StoredNodeToken {
  if (!object(value)) return false;
  const keys = Object.keys(value);
  if (keys.length < 3 || keys.length > 4 || !keys.every(k => ALLOWED_STORED_TOKEN_KEYS.has(k))) {
    return false;
  }
  if (!keys.includes('instanceId') || !keys.includes('endpoint') || !keys.includes('uiToken')) {
    return false;
  }
  if (value.clientId !== undefined && !isValidTtClientIdToken(value.clientId)) {
    return false;
  }
  return str(value.instanceId) && value.instanceId.length > 0 && value.instanceId.trim() === value.instanceId &&
    str(value.endpoint) && normalizeNodeEndpoint(value.endpoint) === value.endpoint &&
    isValidBridgeSecretToken(value.uiToken);
}

/** Read the schema-v2 node token table, projecting only whitelisted valid entries. */
export function readNodeTokens(storage?: StorageLike): Record<string, StoredNodeToken> {
  try {
    const raw = (storage ?? globalThis.localStorage).getItem(NODE_TOKENS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!object(parsed) || parsed.version !== NODE_TOKENS_SCHEMA_VERSION ||
        !object(parsed.tokens) || Array.isArray(parsed.tokens) ||
        Object.keys(parsed).some(k => k !== 'version' && k !== 'tokens')) {
      return {};
    }
    const out: Record<string, StoredNodeToken> = {};
    for (const [nodeId, entry] of Object.entries(parsed.tokens)) {
      if (!validNodeId(nodeId) || !validStoredNodeToken(entry)) continue;
      out[nodeId] = {
        instanceId: entry.instanceId,
        endpoint: entry.endpoint,
        uiToken: entry.uiToken,
        ...(entry.clientId ? { clientId: entry.clientId } : {}),
      };
    }
    return out;
  } catch { return {}; }
}

export function readNodeToken(nodeId: string, storage?: StorageLike): StoredNodeToken | null {
  if (!validNodeId(nodeId)) return null;
  try {
    const tokens = readNodeTokens(storage);
    if (!Object.hasOwn(tokens, nodeId)) return null;
    const entry = tokens[nodeId]!;
    // Keep the serialized v2 token table and legacy object projections unchanged.
    if (!entry.clientId) Object.defineProperty(entry, 'legacyToken', { value: true });
    return entry;
  } catch { return null; }
}

export function validateStoredNodeToken(token: StoredNodeToken,
  expected: { instanceId: string; endpoint: string; clientId?: string },
): 'instance_mismatch' | 'token_invalid' | 'legacy_token' | null {
  if (token.instanceId !== expected.instanceId ||
      normalizeNodeEndpoint(token.endpoint) !== normalizeNodeEndpoint(expected.endpoint)) return 'instance_mismatch';
  if (!isValidBridgeSecretToken(token.uiToken)) return 'token_invalid';
  if (!token.clientId) return 'legacy_token';
  if (token.clientId !== expected.clientId) return 'token_invalid';
  return null;
}

export function writeNodeToken(nodeId: string, entry: StoredNodeToken, storage?: StorageLike): void {
  if (!validNodeId(nodeId)) throw new TypeError('Invalid node ID');
  if (!object(entry)) throw new TypeError('Invalid node token entry');
  const instanceId = str(entry.instanceId) ? entry.instanceId.trim() : '';
  if (!instanceId || instanceId.length > 256) throw new TypeError('Invalid node instance ID');
  const endpoint = normalizeNodeEndpoint(entry.endpoint);
  if (!endpoint) throw new TypeError('Invalid node endpoint');
  if (!isValidBridgeSecretToken(entry.uiToken)) throw new TypeError('Invalid node UI token');
  if (entry.clientId !== undefined && !isValidTtClientIdToken(entry.clientId)) {
    throw new TypeError('Invalid TT client ID');
  }
  const targetStorage = storage ?? (globalThis.localStorage as StorageLike | undefined);
  if (!targetStorage) throw new Error('localStorage unavailable');
  const tokens = readNodeTokens(targetStorage);
  tokens[nodeId] = {
    instanceId,
    endpoint,
    uiToken: entry.uiToken,
    ...(entry.clientId ? { clientId: entry.clientId } : {}),
  };
  const store: NodeTokensStoreV2 = { version: NODE_TOKENS_SCHEMA_VERSION, tokens };
  targetStorage.setItem(NODE_TOKENS_STORAGE_KEY, JSON.stringify(store));
}

export function deleteNodeToken(nodeId: string, storage?: StorageLike): void {
  if (!validNodeId(nodeId)) return;
  const targetStorage = storage ?? (globalThis.localStorage as StorageLike | undefined);
  if (!targetStorage) return;
  const tokens = readNodeTokens(targetStorage);
  if (!Object.hasOwn(tokens, nodeId)) return;
  delete tokens[nodeId];
  const store: NodeTokensStoreV2 = { version: NODE_TOKENS_SCHEMA_VERSION, tokens };
  targetStorage.setItem(NODE_TOKENS_STORAGE_KEY, JSON.stringify(store));
}

export function clearAllNodeTokens(storage?: StorageLike): void {
  const targetStorage = storage ?? (globalThis.localStorage as StorageLike | undefined);
  if (!targetStorage) return;
  targetStorage.removeItem(NODE_TOKENS_STORAGE_KEY);
}

export function clearLegacyRememberedAuth(storage?: StorageLike): void {
  const targetStorage = storage ?? (globalThis.localStorage as StorageLike | undefined);
  if (!targetStorage) return;
  targetStorage.removeItem(LEGACY_REMEMBERED_AUTH_KEY);
}

/* -------------------------------------------------------------------------- */
/* Protocol response types and errors                                          */
/* -------------------------------------------------------------------------- */

export interface TtCapabilities {
  ttClientIsolation?: boolean;
  ttConsole?: boolean;
  usageDelta?: boolean;
}

export interface BridgeInfo {
  ok: true;
  protocolVersion: 1;
  instanceId: string;
  pluginVersion: string;
  agyVersion: string;
  capabilities?: TtCapabilities;
}
export interface HealthResult extends BridgeInfo {
  mode: 'remote-node';
  engineMode: 'acp';
  acpAvailable: boolean;
}
export interface PairResult extends BridgeInfo {
  uiToken: string;
  clientId?: string;
  v1ApiKey: string;
  v1Path: typeof BRIDGE_V1_PATH;
  bridgeModel: AcceptedBridgeModelId;
}
export interface StatusResult extends BridgeInfo {
  engineMode: 'acp';
  activeChatKey: string;
  acpConnected: boolean;
  acpSessionId: string | null;
  selectedModel: string;
  busy: boolean;
  acpAvailable: boolean;
  runtimeGeneration?: string;
  ledgerEpoch?: string;
  usageHighWatermark?: number;
  appliedConfigRevision?: string | number | null;
  accountLabel?: string;
  authenticated?: boolean;
  remoteAuthState?: 'authenticated' | 'unauthenticated' | 'unknown';
  quota?: OfficialQuotaSnapshot | null;
  contextUsage?: AcpContextUsage | null;
  cacheFreshness?: AcpCacheFreshnessInfo | null;
  sessionTurnCount?: number;
  acpSessionPolicy?: AcpSessionPolicy;
  acpAutoCleanOnDirty?: boolean;
  acpAutoRefresh?: AcpAutoRefreshConfig;
  acpKeepAlive?: AcpKeepAliveConfig;
  compatAssistantPrefill?: boolean;
  keepAlivePendingOnce?: boolean;
  lastTurnError?: TtLastTurnError | null;
}
export interface TtLastTurnError extends AcpTurnErrorEvent {
  seq: number;
}
export interface TtUsageDeltaResponse {
  ok: true;
  instanceId: string;
  clientId: string;
  ledgerEpoch: string;
  oldestAvailableId: number;
  highWatermark: number;
  nextAfterId: number;
  hasMore: boolean;
  gap: boolean;
  records: TtRemoteUsageDeltaRecord[];
}
export interface TtApplyConfigResponse {
  ok: true;
  revision: string | number;
  runtimeGeneration: string;
  promptLayers: AcpPromptLayersApiPayload;
  preferences: AcpPreferencesResponse;
}
interface ModelSelection {
  ok: boolean;
  engineMode: 'acp';
  selectedModel: string;
  staleSelectedModel: boolean;
}
export interface ModelsResult extends ModelSelection {
  available: boolean;
  models: { id: string; label: string }[];
  fetchedAt: number;
  error?: string;
}
export interface SetModelResult extends ModelSelection { rejected?: boolean }
export const isModelRejected = (result: SetModelResult) => !result.ok || result.rejected === true;
export interface IntentResult {
  ok: true;
  engineMode: 'acp';
  quiet: false;
  ticketToken: string;
  ticket?: { chatKey?: string };
  runtimeGeneration?: string;
  turnErrorSeq?: number;
}
export interface FreshSessionResult {
  ok: boolean;
  reset: boolean;
  engineMode: 'acp';
  model: string;
  chatKey: string;
  error?: string;
}

export type BridgeErrorKind =
  | 'unauthorized' | 'acp_auth_required' | 'insecure_transport_forbidden' | 'legacy_node' |
  'rate_limited' | 'bad_request' | 'forbidden' | 'not_found' | 'payload_too_large' |
  'server_error' | 'network' | 'offline' | 'timeout' | 'aborted' | 'invalid_response' |
  'instance_mismatch' | 'busy';

export class ExternalBridgeError extends Error {
  readonly kind: BridgeErrorKind;
  readonly status?: number;
  readonly retryAfterSec: number | null;
  readonly serverCode?: string;

  constructor(kind: BridgeErrorKind, status?: number,
    retryAfterSec: number | null = null, message: string = kind, serverCode?: string) {
    super(message);
    this.name = 'ExternalBridgeError';
    this.kind = kind;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
    this.serverCode = serverCode;
  }
}

function retryDelay(raw: string | null): number | null {
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number.isSafeInteger(+raw) ? +raw : null;
  const date = /^[A-Za-z]/.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : null;
}

// Race the entire operation (including body parsing), even if the transport ignores abort.
export async function withDeadline<T>(ms: number, caller: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(new ExternalBridgeError('aborted'));
  if (caller?.aborted) throw new ExternalBridgeError('aborted');
  caller?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new ExternalBridgeError('timeout')), ms);
  let runPromise: Promise<T> | undefined;
  try {
    const stopped = new Promise<never>((_, reject) => controller.signal.addEventListener('abort',
      () => reject(controller.signal.reason), { once: true }));
    runPromise = run(controller.signal);
    return await Promise.race([stopped, runPromise]);
  } finally {
    // The transport may ignore abort; swallow late rejections after the race has settled.
    runPromise?.catch(() => { /* deadline already settled */ });
    clearTimeout(timer);
    caller?.removeEventListener('abort', abort);
  }
}

function chat(value: string) {
  const key = str(value) && value.trim();
  if (!key || key.length > 256) throw new ExternalBridgeError('bad_request');
  return key;
}

const info = (v: Json) => v.ok === true && v.protocolVersion === TT_BRIDGE_PROTOCOL_VERSION &&
  str(v.instanceId) && !!v.instanceId.trim() && str(v.pluginVersion) && str(v.agyVersion);
const selection = (v: Json) => bool(v.ok) && str(v.selectedModel) && bool(v.staleSelectedModel);
const optionalError = (v: Json) => v.error === undefined || str(v.error);
const isUiPath = (path: string) => path.startsWith('/tt/ui/');
const isLegacyProbePath = (path: string) => path === '/tt/health' || path === '/tt/pair';

function extractServerErrorCode(value: unknown): string | undefined {
  if (!object(value)) return undefined;
  if (typeof value.error === 'string' && value.error.trim()) return value.error.trim();
  if (object(value.error)) {
    if (typeof value.error.code === 'string' && value.error.code.trim()) return value.error.code.trim();
    if (typeof value.error.type === 'string' && value.error.type.trim()) return value.error.type.trim();
  }
  if (typeof value.code === 'string' && value.code.trim()) return value.code.trim();
  if (typeof value.type === 'string' && value.type.trim()) return value.type.trim();
  return undefined;
}

function extractServerErrorMessage(value: unknown): string | undefined {
  if (!object(value)) return undefined;
  if (typeof value.message === 'string' && value.message.trim()) return value.message.trim();
  if (object(value.error) && typeof value.error.message === 'string' && value.error.message.trim()) {
    return value.error.message.trim();
  }
  return undefined;
}

function isAcpAuthRequired(value: unknown): boolean {
  if (!object(value)) return false;
  if (value.error === 'acp_auth_required') return true;
  if (object(value.error)) {
    if (value.error.type === 'acp_auth_required' || value.error.code === 'acp_auth_required') return true;
  }
  return value.type === 'acp_auth_required' || value.code === 'acp_auth_required';
}

function validPairResponse(v: Json, nodeSecret: string): boolean {
  if (!info(v)) return false;
  const instanceId = v.instanceId;
  if (!validInstanceId(instanceId)) return false;
  const uiToken = v.uiToken;
  const v1ApiKey = v.v1ApiKey;
  if (!isValidBridgeSecretToken(uiToken) || !isValidBridgeSecretToken(v1ApiKey)) return false;
  if (uiToken === v1ApiKey || uiToken === nodeSecret || v1ApiKey === nodeSecret) return false;
  if (containsCredential(instanceId, [nodeSecret, uiToken, v1ApiKey])) return false;
  return v.v1Path === BRIDGE_V1_PATH && isBridgeModelId(v.bridgeModel);
}

function statusKind(status: number, path: string, serverCode?: string): BridgeErrorKind {
  switch (status) {
    case 400: return 'bad_request';
    case 401: return path === '/tt/health' ? 'legacy_node' : 'unauthorized';
    case 403: return serverCode === 'insecure_transport_forbidden' ? 'insecure_transport_forbidden' : 'forbidden';
    case 404: return isLegacyProbePath(path) ? 'legacy_node' : 'not_found';
    case 409: return 'busy';
    case 413: return 'payload_too_large';
    case 429: return 'rate_limited';
    default: return status >= 500 ? 'server_error' : 'invalid_response';
  }
}

function isBrowserOffline(): boolean {
  try {
    const nav = (globalThis as { navigator?: { onLine?: boolean } }).navigator;
    return nav?.onLine === false;
  } catch { return false; }
}

/* -------------------------------------------------------------------------- */
/* TtNodeClient                                                                */
/* -------------------------------------------------------------------------- */

export interface TtNodeClientOptions {
  endpoint: string;
  uiToken?: string;
  clientId?: string;
  fetchImpl?: typeof fetch;
  onUnauthorized?: (endpoint: string) => void;
  defaultTimeoutMs?: number;
}

type AuthMode = 'none' | 'node' | 'ui';

interface NodeRequestInit {
  method: 'GET' | 'POST';
  auth: AuthMode;
  body?: Json;
  nodeSecret?: string;
  signal?: AbortSignal;
  requireEngineMode?: boolean;
  timeoutMs?: number;
}

export class TtNodeClient {
  private readonly baseEndpoint: string;
  private readonly uiToken?: string;
  private readonly clientId?: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly onUnauthorized?: (endpoint: string) => void;
  private readonly defaultTimeoutMs: number;

  constructor(options: TtNodeClientOptions) {
    const normalized = normalizeNodeEndpoint(options.endpoint);
    if (!normalized) throw new TypeError('Invalid node endpoint');
    if (options.clientId !== undefined && !isValidTtClientIdToken(options.clientId)) {
      throw new TypeError('Invalid TT client ID');
    }
    this.baseEndpoint = normalized;
    this.uiToken = options.uiToken;
    this.clientId = options.clientId;
    this.fetchImpl = options.fetchImpl;
    this.onUnauthorized = options.onUnauthorized;
    this.defaultTimeoutMs = typeof options.defaultTimeoutMs === 'number' &&
      Number.isFinite(options.defaultTimeoutMs) && options.defaultTimeoutMs > 0
      ? options.defaultTimeoutMs : DEFAULT_NODE_TIMEOUT_MS;
  }

  get endpoint() { return this.baseEndpoint; }

  private request<T>(path: string, init: NodeRequestInit,
    validate: (v: Json) => boolean, invalidKind: BridgeErrorKind = 'invalid_response',
    message?: string): Promise<T> {
    const headers: Record<string, string> = {};
    const ui = isUiPath(path);
    if (this.clientId && (ui || path === '/tt/pair')) {
      headers[TT_CLIENT_ID_HEADER_NAME] = this.clientId;
    }
    if (init.auth === 'ui') {
      if (!isValidBridgeSecretToken(this.uiToken)) {
        return Promise.reject(new ExternalBridgeError('unauthorized'));
      }
      headers.Authorization = 'Bearer ' + this.uiToken;
    } else if (init.auth === 'node') {
      const secret = init.nodeSecret;
      if (typeof secret !== 'string' || !secret.trim() || /[\r\n\u0000-\u001f\u007f]/.test(secret)) {
        return Promise.reject(new ExternalBridgeError('bad_request'));
      }
      headers.Authorization = 'Bearer ' + secret;
    }
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const url = this.baseEndpoint + path;
    const requireEngineMode = init.requireEngineMode ?? ui;
    const timeoutMs = init.timeoutMs ?? this.defaultTimeoutMs;
    return withDeadline(timeoutMs, init.signal, async signal => {
      try {
        signal.throwIfAborted();
        const res = await (this.fetchImpl ?? globalThis.fetch)(url, {
          method: init.method,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          headers,
          signal,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        });
        signal.throwIfAborted();
        if (!res.ok) {
          const errorBody: unknown = await res.json().catch(() => null);
          signal.throwIfAborted();
          const serverCode = extractServerErrorCode(errorBody);
          const serverMessage = extractServerErrorMessage(errorBody);
          const kind: BridgeErrorKind = isAcpAuthRequired(errorBody)
            ? 'acp_auth_required'
            : statusKind(res.status, path, serverCode);
          const retryAfterSec = kind === 'rate_limited' ? retryDelay(res.headers.get('Retry-After')) : null;
          if (kind === 'unauthorized' && ui && init.auth === 'ui') {
            try { this.onUnauthorized?.(this.baseEndpoint); } catch { /* Caller callback must not break revocation flow. */ }
          }
          throw new ExternalBridgeError(kind, res.status, retryAfterSec, serverMessage ?? kind, serverCode);
        }
        const data: unknown = await res.json().catch(() => null);
        signal.throwIfAborted();
        if (isAcpAuthRequired(data)) {
          throw new ExternalBridgeError('acp_auth_required', res.status, null, 'acp_auth_required', 'acp_auth_required');
        }
        if (!object(data) || (requireEngineMode && data.engineMode !== 'acp') || !validate(data)) {
          throw new ExternalBridgeError(invalidKind, res.status, null, message);
        }
        return data as T;
      } catch (error) {
        if (error instanceof ExternalBridgeError) throw error;
        if (signal.aborted) {
          if (signal.reason instanceof ExternalBridgeError) throw signal.reason;
          throw new ExternalBridgeError('aborted');
        }
        if (error instanceof Error && error.name === 'AbortError') throw new ExternalBridgeError('aborted');
        if (isBrowserOffline()) throw new ExternalBridgeError('offline');
        throw new ExternalBridgeError('network');
      }
    });
  }

  getHealth(signal?: AbortSignal) {
    return this.request<HealthResult>('/tt/health', { method: 'GET', auth: 'none', signal },
      v => info(v) && v.mode === 'remote-node' && v.engineMode === 'acp' && bool(v.acpAvailable),
      'legacy_node');
  }

  async pair(nodeSecret: string, signal?: AbortSignal) {
    if (typeof nodeSecret !== 'string' || !nodeSecret.trim() || /[\r\n\u0000-\u001f\u007f]/.test(nodeSecret)) {
      throw new ExternalBridgeError('bad_request');
    }
    const body: Json = this.clientId ? { clientId: this.clientId } : {};
    try {
      return await this.request<PairResult>('/tt/pair',
        { method: 'POST', auth: 'node', nodeSecret, body, signal },
        v => validPairResponse(v, nodeSecret));
    } catch (error) {
      if (!(error instanceof ExternalBridgeError) || error.kind !== 'unauthorized' || error.status !== 401) {
        throw error;
      }
      // A legacy remote-node returns 401 on /tt/pair and 401/404 (or a legacy shape) on /tt/health.
      try {
        await this.getHealth(signal);
      } catch (probeError) {
        if (probeError instanceof ExternalBridgeError && probeError.kind === 'legacy_node') {
          throw new ExternalBridgeError('legacy_node', probeError.status, null,
            '该节点版本过旧，请升级 remote-node 后重试');
        }
        if (probeError instanceof ExternalBridgeError && probeError.kind === 'aborted') {
          throw probeError;
        }
        // Network/timeout probe failures keep the original 401 unauthorized error.
        throw error;
      }
      throw new ExternalBridgeError('unauthorized', 401, null, '节点配对密钥不匹配，请重新复制配对串');
    }
  }

  getStatus(chatKey?: string, signal?: AbortSignal) {
    const query = chatKey ? '?chatKey=' + encodeURIComponent(chatKey) : '';
    return this.request<StatusResult>('/tt/ui/status' + query, { method: 'GET', auth: 'ui', signal },
      v => info(v) && str(v.activeChatKey) && bool(v.acpConnected) &&
        (v.acpSessionId === null || str(v.acpSessionId)) && str(v.selectedModel) &&
        bool(v.busy) && bool(v.acpAvailable));
  }

  getModels({ refresh, signal }: { refresh?: boolean; signal?: AbortSignal } = {}) {
    const query = refresh === undefined ? '' : '?refresh=' + Number(refresh);
    return this.request<ModelsResult>('/tt/ui/models' + query, { method: 'GET', auth: 'ui', signal },
      v => selection(v) && bool(v.available) && Array.isArray(v.models) &&
        v.models.every(m => object(m) && str(m.id) && str(m.label)) &&
        Number.isFinite(v.fetchedAt) && optionalError(v));
  }

  setModel(model: string, chatKey?: string, signal?: AbortSignal) {
    return this.request<SetModelResult>('/tt/ui/model',
      { method: 'POST', auth: 'ui', body: { model, ...(chatKey ? { chatKey } : {}) }, signal },
      v => selection(v) && (v.rejected === undefined || bool(v.rejected)));
  }

  async setActiveChat(chatKey: string, chatIdentity?: { kind?: string; ownerId?: string; chatId?: string },
    signal?: AbortSignal) {
    const key = chat(chatKey);
    return this.request<{ ok: true; engineMode: 'acp'; chatKey: string }>('/tt/ui/active-chat',
      { method: 'POST', auth: 'ui', body: { chatKey: key, chatIdentity }, signal },
      v => v.ok === true && str(v.chatKey));
  }

  async postHumanIntent(payload: { type: string; chatKey: string; [k: string]: unknown },
    { timeoutMs = 4000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}) {
    const chatKey = chat(payload.chatKey);
    return withDeadline(timeoutMs, signal, inner => this.request<IntentResult>('/tt/ui/human-intent',
      { method: 'POST', auth: 'ui', body: { ...payload, chatKey }, signal: inner },
      v => v.ok === true && v.quiet === false && str(v.ticketToken) && !!v.ticketToken.trim() &&
        (v.ticket === undefined || (object(v.ticket) && (v.ticket.chatKey === undefined ||
          (str(v.ticket.chatKey) && v.ticket.chatKey.trim() === chatKey)))),
      'invalid_response', 'Expected a non-quiet ticket with a token for the requested chat'));
  }

  async freshSession(chatKey: string, model?: string, signal?: AbortSignal) {
    const key = chat(chatKey);
    return this.request<FreshSessionResult>('/tt/ui/fresh-session',
      { method: 'POST', auth: 'ui', body: { chatKey: key, model }, signal },
      v => bool(v.ok) && bool(v.reset) && str(v.model) && str(v.chatKey) && optionalError(v));
  }

  /* ---- Wave 5B Console & Usage Delta endpoints ---- */

  getUsageDelta(options: { afterId?: number; limit?: number; epoch?: string; signal?: AbortSignal } = {}) {
    const params = new URLSearchParams();
    if (typeof options.afterId === 'number' && Number.isSafeInteger(options.afterId) && options.afterId >= 0) {
      params.set('afterId', String(options.afterId));
    }
    if (typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit >= 1) {
      params.set('limit', String(Math.min(200, options.limit)));
    }
    if (typeof options.epoch === 'string' && options.epoch.trim()) {
      params.set('epoch', options.epoch.trim());
    }
    const qs = params.toString();
    return this.request<TtUsageDeltaResponse>(
      '/tt/ui/usage/delta' + (qs ? '?' + qs : ''),
      { method: 'GET', auth: 'ui', signal: options.signal, requireEngineMode: false },
      v => v.ok === true && str(v.instanceId) && str(v.ledgerEpoch) &&
        typeof v.nextAfterId === 'number' && bool(v.hasMore) && bool(v.gap) && Array.isArray(v.records),
    );
  }

  getPrompts(options: {
    sessionId?: string;
    chatKey?: string;
    recordId?: number;
    ledgerEpoch?: string;
    focusRecordId?: number;
    focusTurnNumber?: number;
    signal?: AbortSignal;
  } = {}) {
    const params = new URLSearchParams();
    if (options.sessionId) params.set('sessionId', options.sessionId);
    if (options.chatKey) params.set('chatKey', options.chatKey);
    if (typeof options.recordId === 'number' && Number.isSafeInteger(options.recordId) && options.recordId > 0) {
      params.set('recordId', String(options.recordId));
    }
    if (options.ledgerEpoch) params.set('ledgerEpoch', options.ledgerEpoch);
    if (typeof options.focusRecordId === 'number' && Number.isSafeInteger(options.focusRecordId) && options.focusRecordId > 0) {
      params.set('focusRecordId', String(options.focusRecordId));
    }
    if (typeof options.focusTurnNumber === 'number' && Number.isSafeInteger(options.focusTurnNumber) && options.focusTurnNumber > 0) {
      params.set('focusTurnNumber', String(options.focusTurnNumber));
    }
    const qs = params.toString();
    return this.request<AcpPromptsResponse>(
      '/tt/ui/prompts' + (qs ? '?' + qs : ''),
      { method: 'GET', auth: 'ui', signal: options.signal, requireEngineMode: false },
      v => bool(v.ok) && Array.isArray(v.turns),
    );
  }

  applyConfig(
    payload: {
      revision: number | string;
      preferences: AcpPreferencesPatch;
      promptLayers?: AcpPromptLayersConfig;
    },
    signal?: AbortSignal,
  ) {
    return this.request<TtApplyConfigResponse>(
      '/tt/ui/config/apply',
      {
        method: 'POST',
        auth: 'ui',
        body: {
          revision: payload.revision,
          preferences: payload.preferences,
          ...(payload.promptLayers ? { promptLayers: payload.promptLayers } : {}),
        } as unknown as Json,
        signal,
        requireEngineMode: false,
      },
      v => v.ok === true && str(v.runtimeGeneration),
    );
  }

  setPreferences(patch: AcpPreferencesPatch, signal?: AbortSignal) {
    return this.request<AcpPreferencesResponse>(
      '/tt/ui/preferences',
      { method: 'POST', auth: 'ui', body: patch as unknown as Json, signal, requireEngineMode: false },
      v => bool(v.ok),
    );
  }

  triggerKeepAliveNow(payload: AcpKeepAliveNowRequest = {}, signal?: AbortSignal) {
    return this.request<AcpKeepAliveNowResponse>(
      '/tt/ui/keepalive-now',
      { method: 'POST', auth: 'ui', body: payload as unknown as Json, signal, requireEngineMode: false },
      v => bool(v.ok) && bool(v.pending),
    );
  }

  getPromptLayers(options: { scope?: PromptLayersScope; chatKey?: string } = {}, signal?: AbortSignal) {
    const params = new URLSearchParams();
    if (options.scope) params.set('scope', options.scope);
    if (options.chatKey) params.set('chatKey', options.chatKey);
    const qs = params.toString();
    return this.request<AcpPromptLayersApiPayload>(
      '/tt/ui/prompt-layers' + (qs ? '?' + qs : ''),
      { method: 'GET', auth: 'ui', signal, requireEngineMode: false },
      v => bool(v.ok) && object(v.config),
    );
  }

  savePromptLayers(
    config: AcpPromptLayersConfig,
    options: { scope?: PromptLayersScope; chatKey?: string; chatLabel?: string } = {},
    signal?: AbortSignal,
  ) {
    const body: Json = {
      config: config as unknown as Json,
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.chatKey ? { chatKey: options.chatKey } : {}),
      ...(options.chatLabel ? { chatLabel: options.chatLabel } : {}),
    };
    return this.request<AcpPromptLayersApiPayload>(
      '/tt/ui/prompt-layers',
      { method: 'POST', auth: 'ui', body, signal, requireEngineMode: false },
      v => bool(v.ok) && object(v.config),
    );
  }

  updatePromptLayersChatOverride(request: AcpPromptLayersChatOverrideRequest, signal?: AbortSignal) {
    return this.request<AcpPromptLayersApiPayload>(
      '/tt/ui/prompt-layers/chat-override',
      { method: 'POST', auth: 'ui', body: request as unknown as Json, signal, requireEngineMode: false },
      v => bool(v.ok) && object(v.config),
    );
  }

  triggerPromptLayersTail(options: { cancel?: boolean; chatKey?: string } = {}, signal?: AbortSignal) {
    return this.request<{ ok: boolean; pendingManualTrigger?: boolean; error?: string }>(
      '/tt/ui/prompt-layers/trigger-tail',
      { method: 'POST', auth: 'ui', body: options as unknown as Json, signal, requireEngineMode: false },
      v => bool(v.ok),
    );
  }

  syncToolPrompts(request: ToolPromptSyncRequest, signal?: AbortSignal) {
    return this.request<ToolPromptSyncResponse>(
      '/tt/ui/prompt-layers/tool-prompts/sync',
      { method: 'POST', auth: 'ui', body: request as unknown as Json, signal, requireEngineMode: false },
      v => bool(v.ok),
    );
  }

  getAuthStatus(signal?: AbortSignal) {
    return this.request<AcpAuthStatusResponse>(
      '/tt/ui/auth/status',
      { method: 'GET', auth: 'ui', signal, requireEngineMode: false },
      v => bool(v.ok) && str(v.state),
    );
  }

  startWebLogin(signal?: AbortSignal) {
    return this.request<AcpAuthStatusResponse>(
      '/tt/ui/auth/start',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false },
      v => bool(v.ok) && str(v.state),
    );
  }

  submitWebLogin(code: string, signal?: AbortSignal) {
    return this.request<AcpAuthStatusResponse>(
      '/tt/ui/auth/submit',
      { method: 'POST', auth: 'ui', body: { code }, signal, requireEngineMode: false },
      v => bool(v.ok) && str(v.state),
    );
  }

  cancelWebLogin(signal?: AbortSignal) {
    return this.request<AcpAuthStatusResponse>(
      '/tt/ui/auth/cancel',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false },
      v => bool(v.ok) && str(v.state),
    );
  }

  logoutAuth(signal?: AbortSignal) {
    return this.request<AcpAuthStatusResponse>(
      '/tt/ui/auth/logout',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false },
      v => bool(v.ok) && str(v.state),
    );
  }

  refreshAccount(signal?: AbortSignal) {
    return this.request<AcpAuthStatusResponse>(
      '/tt/ui/auth/refresh-account',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false, timeoutMs: 30_000 },
      v => bool(v.ok) && str(v.state),
    );
  }

  reconnectAuth(signal?: AbortSignal) {
    return this.request<AcpAuthStatusResponse>(
      '/tt/ui/auth/reconnect',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false, timeoutMs: 30_000 },
      v => bool(v.ok) && str(v.state),
    );
  }

  refreshQuota(signal?: AbortSignal) {
    return this.request<AcpQuotaRefreshResponse>(
      '/tt/ui/quota/refresh',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false, timeoutMs: 30_000 },
      v => bool(v.ok) && object(v.quota),
    );
  }

  getLogs(options: { level?: 'all' | 'warn' | 'error' | 'debug'; limit?: number } = {}, signal?: AbortSignal) {
    const params = new URLSearchParams();
    if (options.level) params.set('level', options.level);
    if (typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit > 0) {
      params.set('limit', String(options.limit));
    }
    const qs = params.toString();
    return this.request<AcpLogsResponse>(
      '/tt/ui/logs' + (qs ? '?' + qs : ''),
      { method: 'GET', auth: 'ui', signal, requireEngineMode: false },
      v => bool(v.ok) && Array.isArray(v.entries),
    );
  }

  clearLogs(signal?: AbortSignal) {
    return this.request<AcpLogsClearResponse>(
      '/tt/ui/logs/clear',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false },
      v => bool(v.ok),
    );
  }

  setDiagnosticDebug(enabled: boolean, signal?: AbortSignal) {
    return this.request<AcpLogsDebugResponse>(
      '/tt/ui/logs/debug',
      { method: 'POST', auth: 'ui', body: { enabled }, signal, requireEngineMode: false },
      v => bool(v.ok) && bool(v.debugEnabled),
    );
  }

  checkUpdate(signal?: AbortSignal) {
    return this.request<RemoteNodeUpdateCheckResponse>(
      '/tt/ui/update/check',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false },
      v => bool(v.ok),
    );
  }

  triggerUpdate(signal?: AbortSignal) {
    return this.request<RemoteNodeUpdateResponse>(
      '/tt/ui/update',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false },
      v => bool(v.ok),
    );
  }

  upgradeAgy(signal?: AbortSignal) {
    return this.request<RemoteNodeAgyUpgradeResponse>(
      '/tt/ui/agy/upgrade',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false },
      v => bool(v.ok),
    );
  }

  restartNode(signal?: AbortSignal) {
    return this.request<RemoteNodeRestartResponse>(
      '/tt/ui/restart',
      { method: 'POST', auth: 'ui', body: {}, signal, requireEngineMode: false },
      v => bool(v.ok),
    );
  }
}
