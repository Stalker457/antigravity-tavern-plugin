/**
 * 服务端安全写入 SillyTavern `secrets.json`（`api_key_custom`）。
 *
 * 只读核对结论（ST v1.19.0 `src/endpoints/secrets.js`）：
 * - 新格式为 `Record<string, SecretValue[]>`，`SecretValue = { id, value, label, active }`；
 * - 同一 key 下必须恰好一条 `active: true`；
 * - 写入使用 4 空格缩进 + 原子替换。
 *
 * Step 14：桥接待机时绝不抢占用户原有 `api_key_custom` 激活态；
 * bridge 条目复用稳定 UUID，支持按 id 精确恢复用户原激活密钥。
 *
 * 红线：`bridgeSecret` 只在 Node 侧落盘，绝不返回浏览器。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeTextAtomicSync } from '../shared/atomic-fs.js';

const CUSTOM_KEY = 'api_key_custom';
const SECRET_LABEL = 'Antigravity Tavern Bridge';
/** 旧版字符串格式无法获知原 label，迁移时使用一个明确的用户侧标签。 */
const LEGACY_CUSTOM_LABEL = 'Custom API Key';

export interface WriteBridgeApiKeyOptions {
  activate?: boolean;
}

export interface WriteBridgeApiKeyResult {
  secretsPath: string;
  secretId: string;
  previousActiveSecretId: string | null;
}

type JsonObject = Record<string, unknown>;
type SecretsFile = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function secretsPathOf(tavernDataDir: string): string {
  return path.join(tavernDataDir, 'default-user', 'secrets.json');
}

/** secrets.json 读取结果（P0-2：必须显式区分「不存在」与「存在但损坏」）。 */
interface SecretsFileReadResult {
  /** 文件是否真实存在。 */
  exists: boolean;
  /** 文件存在但 JSON 解析失败 / 顶层不是对象：**绝不允许**用空对象覆写。 */
  parseFailed: boolean;
  /** 解析结果；`parseFailed` 时为空对象。 */
  parsed: SecretsFile;
}

/**
 * 读取 secrets.json。
 *
 * P0-2：解析失败必须显式上报 `parseFailed`。旧实现只返回 `{}`，调用方据此
 * 整文件覆写，用户所有 Provider API Key 会被永久清空。
 * `restoreUserApiKey` 会据此安全返回，绝不覆盖不可解析的文件。
 */
function readSecretsFile(secretsPath: string): SecretsFileReadResult {
  let raw: string;
  try {
    raw = fs.readFileSync(secretsPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // 读不到即视为不存在（含 ENOENT / 权限等）：绝不写入。
    return { exists: code !== 'ENOENT', parseFailed: false, parsed: {} };
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (!isJsonObject(value)) {
      // 合法 JSON 但不是对象：结构不可识别，同样按损坏处理。
      return { exists: true, parseFailed: true, parsed: {} };
    }
    return { exists: true, parseFailed: false, parsed: value };
  } catch {
    return { exists: true, parseFailed: true, parsed: {} };
  }
}

/**
 * 取出 `api_key_custom` 条目数组（顶层对象做浅拷贝，避免污染原始解析结果）。
 * 兼容历史字符串格式：迁移为一条用户侧密钥，绝不误判为 bridge 条目。
 */
function readCustomEntries(parsed: SecretsFile): unknown[] {
  const raw = parsed[CUSTOM_KEY];
  if (Array.isArray(raw)) {
    return raw.map((item) => (isJsonObject(item) ? { ...item } : item));
  }
  if (typeof raw === 'string' && raw.length > 0) {
    return [
      {
        id: crypto.randomUUID(),
        value: raw,
        label: LEGACY_CUSTOM_LABEL,
        active: true,
      },
    ];
  }
  return [];
}

function entryId(entry: unknown): string | null {
  if (!isJsonObject(entry)) return null;
  const id = entry.id;
  return typeof id === 'string' && id ? id : null;
}

function isBridgeEntry(entry: unknown): entry is JsonObject {
  return isJsonObject(entry) && entry.label === SECRET_LABEL;
}

/**
 * 原子写入：先写唯一临时文件并收紧至 0o600，再 rename 覆盖；rename 不被允许时就地复制。
 */
function writeAtomic(target: string, contents: string): void {
  writeTextAtomicSync(target, contents, { mode: 0o600 });
}

/**
 * 无损同步 `api_key_custom` 中的 bridge 条目。
 *
 * - 完整保留其它 provider 与所有非 bridge 自定义条目；
 * - 复用既有 bridge 条目的 UUID（历史重复条目只保留一条），保证跨重启稳定；
 * - `activate: false`（ST 启动默认）：用户已有激活条目时绝不抢占；
 * - `activate: true`（auto-bind）：记录并取消用户原激活条目，改激活 bridge。
 */
export function syncBridgeApiKey(
  tavernDataDir: string,
  bridgeSecret: string,
  options: WriteBridgeApiKeyOptions = {},
): WriteBridgeApiKeyResult {
  const secretsPath = secretsPathOf(tavernDataDir);
  const { parseFailed, parsed } = readSecretsFile(secretsPath);
  // P0-2：文件存在但损坏时绝不覆写 —— 否则用户所有 Provider API Key 一次性清空。
  // 外层 `index.ts` 已有 try/catch 降级日志，这里直接抛错最安全。
  if (parseFailed) {
    throw new Error('secrets.json parse failed, refusing to overwrite');
  }
  const entries = readCustomEntries(parsed);
  const activate = options.activate !== false;

  const userEntries: unknown[] = [];
  let bridgeBase: JsonObject | null = null;
  let secretId = '';

  for (const item of entries) {
    if (!isBridgeEntry(item)) {
      userEntries.push(item);
      continue;
    }
    // 历史可能残留多条 bridge 条目：全部丢弃，仅复用首个有效 UUID。
    if (!bridgeBase) bridgeBase = item;
    if (!secretId) {
      const id = entryId(item);
      if (id) secretId = id;
    }
  }
  if (!secretId) secretId = crypto.randomUUID();

  const previousActive = userEntries.find(
    (item) => isJsonObject(item) && item.active === true,
  );
  const previousActiveSecretId = entryId(previousActive);

  if (activate) {
    // 用户原激活条目让位给 bridge；下次 restore 时按 id 精确恢复。
    for (const item of userEntries) {
      if (isJsonObject(item)) item.active = false;
    }
  }

  // 注意：用户条目可能缺少 id，因此必须用「是否存在 active 条目」判断，
  // 不能只看 previousActiveSecretId 是否为 null。
  const hasActiveUserEntry = previousActive !== undefined;
  const shouldActivateBridge = activate || !hasActiveUserEntry;

  const bridgeEntry: JsonObject = bridgeBase ? { ...bridgeBase } : {};
  bridgeEntry.id = secretId;
  bridgeEntry.value = bridgeSecret;
  bridgeEntry.label = SECRET_LABEL;
  bridgeEntry.active = shouldActivateBridge;

  parsed[CUSTOM_KEY] = [...userEntries, bridgeEntry];
  writeAtomic(secretsPath, JSON.stringify(parsed, null, 4));

  return {
    secretsPath,
    secretId,
    previousActiveSecretId,
  };
}

/**
 * 旧签名兼容：等价于 `activate: true` 的同步。
 */
export function writeBridgeApiKey(
  tavernDataDir: string,
  bridgeSecret: string,
): string {
  return syncBridgeApiKey(tavernDataDir, bridgeSecret, { activate: true })
    .secretsPath;
}

/**
 * 只读解析 secrets.json 元信息，绝不返回任何 `value` 明文。
 */
export function readBridgeSecretMeta(tavernDataDir: string): {
  bridgeSecretId: string | null;
  activeCustomSecretId: string | null;
} {
  const secretsPath = secretsPathOf(tavernDataDir);
  try {
    const raw = fs.readFileSync(secretsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isJsonObject(parsed)) {
      return { bridgeSecretId: null, activeCustomSecretId: null };
    }

    let bridgeSecretId: string | null = null;
    let activeCustomSecretId: string | null = null;
    for (const item of readCustomEntries(parsed)) {
      if (isBridgeEntry(item)) {
        if (!bridgeSecretId) bridgeSecretId = entryId(item);
        continue;
      }
      if (
        activeCustomSecretId === null &&
        isJsonObject(item) &&
        item.active === true
      ) {
        activeCustomSecretId = entryId(item);
      }
    }
    return { bridgeSecretId, activeCustomSecretId };
  } catch {
    return { bridgeSecretId: null, activeCustomSecretId: null };
  }
}

/**
 * 恢复用户原 `api_key_custom` 激活态。
 *
 * - 指定 `targetSecretId` 时按 id 精确恢复；
 * - 目标缺失 / 未指定时安全回退到最后一个非 bridge 条目；
 * - `removeBridgeEntry: true` 时无损移除本插件 bridge 条目；
 * - 其它 provider 原样保留，4 空格缩进原子写入。
 */
export function restoreUserApiKey(
  tavernDataDir: string,
  options: {
    targetSecretId?: string | null;
    removeBridgeEntry?: boolean;
  } = {},
): { restoredSecretId: string | null; removedBridgeEntry: boolean } {
  const secretsPath = secretsPathOf(tavernDataDir);
  const { exists, parseFailed, parsed } = readSecretsFile(secretsPath);
  if (!exists || parseFailed) {
    // 损坏文件绝不覆写：交由用户在 ST 侧手工修复。
    return { restoredSecretId: null, removedBridgeEntry: false };
  }

  const raw = parsed[CUSTOM_KEY];
  if (!Array.isArray(raw) && !(typeof raw === 'string' && raw.length > 0)) {
    return { restoredSecretId: null, removedBridgeEntry: false };
  }

  const entries = readCustomEntries(parsed);
  const targetSecretId =
    typeof options.targetSecretId === 'string' && options.targetSecretId
      ? options.targetSecretId
      : null;

  let targetIndex = -1;
  if (targetSecretId) {
    targetIndex = entries.findIndex(
      (item) => !isBridgeEntry(item) && entryId(item) === targetSecretId,
    );
  }
  if (targetIndex < 0) {
    // 回退：最后一个非 bridge 的合法条目。
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const item = entries[index];
      if (isJsonObject(item) && !isBridgeEntry(item)) {
        targetIndex = index;
        break;
      }
    }
  }

  const shouldRemoveBridge = options.removeBridgeEntry === true;
  const kept: unknown[] = [];
  let removedBridgeEntry = false;
  let restoredSecretId: string | null = null;

  for (let index = 0; index < entries.length; index += 1) {
    const item = entries[index];
    if (isBridgeEntry(item)) {
      if (shouldRemoveBridge) {
        removedBridgeEntry = true;
        continue;
      }
      if (isJsonObject(item)) item.active = false;
      kept.push(item);
      continue;
    }

    if (!isJsonObject(item)) {
      kept.push(item);
      continue;
    }

    if (index === targetIndex) {
      item.active = true;
      const id = entryId(item) ?? crypto.randomUUID();
      item.id = id;
      restoredSecretId = id;
    } else {
      item.active = false;
    }
    kept.push(item);
  }

  // 没有恢复目标，也没有移除任何 bridge 条目：保持文件原样。
  if (restoredSecretId === null && !removedBridgeEntry) {
    return { restoredSecretId: null, removedBridgeEntry: false };
  }

  parsed[CUSTOM_KEY] = kept;
  writeAtomic(secretsPath, JSON.stringify(parsed, null, 4));

  return { restoredSecretId, removedBridgeEntry };
}
