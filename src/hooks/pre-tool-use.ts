/**
 * PreToolUse 工具护栏（极薄零依赖）。
 *
 * Phase 0 定案 5（字节级契约）：
 * - 桥接关闭 / 会话未开启 / 状态缺失 / 状态损坏 / 任何异常 → 立即返回，
 *   **stdout 必须 0 字节**；绝不能输出 `{}`，否则宿主会将其解释为 deny。
 * - 当前 Antigravity 会话显式开启桥接 → 输出合法 JSON：
 *   - 默认 `{ decision: "deny", reason: "..." }`（SillyTavern 角色扮演模式禁止一切工具）；
 *   - 唯一例外：`read_file` 读取本会话 `prompt-overflow/<safeConvId>/` 下
 *     命名严格匹配 `turn-<token>-chunk-<n>.md` 的只读分片 → `{ decision: "allow" }`。
 *
 * 白名单必须与 Sidecar 落盘规则完全一致：
 * - 工具名只接受 `read_file` / `default_api:read_file`，绝不接受写/执行类工具；
 * - 安全模式路线 1（诱导 Agent 执行辅助改名脚本）自 2026-12-01 起永久退役：
 *   `run_command` 在桌面端与 CLI 环境下**一律拒绝**，无任何例外；
 * - 路径必须先 `path.resolve`，再以 `path.relative` 校验**恰好一层**、
 *   无目录分隔符、无 `..`、且文件名匹配分片正则；
 * - 磁盘上真实存在（或父目录存在）时，必须用 `fs.realpathSync` 二次校验
 *   真实路径仍落在 `realAllowedDir` 一层内，防符号链接 / junction 逃逸；
 * - 任何 realpath 异常或异常输入一律安全拒绝（fail-closed），绝不误放。
 *
 * Item 5（`overflowChunksRead: 0` 修复）：放行分片读取后，必须**在 stdout
 * 已经写出决策之后**用极短超时异步回报一次 `POST /tool-check`，让服务端能把
 * `activeTurn.overflowChunksRead` 累加进调试遥测。
 *
 * 上报红线（绝不影响工具放行）：
 * - 决策先写 stdout，再尝试上报；上报失败 / 超时 / 服务端不可达一律静默忽略；
 * - 上报总耗时被硬性限制在 {@link TOOL_CHECK_TIMEOUT_MS}（120ms）以内，
 *   远低于 `hooks.json` 的 10s 超时预算，绝不阻塞 `read_file` 放行；
 * - 真正的可靠数据源是 `stop.ts` 从 transcript 的独立统计，本上报只是
 *   让遥测在读取发生的当下即可见。
 *
 * 依赖纯度：仅 `node:fs` / `node:path` / `node:url` 与 `./common.js`。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  getHookSession,
  isAcpEngineModeActive,
  readRuntimeInfo,
  readStdinJson,
  resolveBridgeHost,
  resolveOverflowCacheDir,
  resolvePluginDataDir,
  writeStdoutJson,
} from './common.js';

/** Antigravity 下发的 PreToolUse 载荷（只声明本 Hook 关心的字段）。 */
export interface PreToolUsePayload {
  conversationId?: string;
  conversation_id?: string;
  trajectory_id?: string;
  toolCall?: unknown;
  toolName?: string;
  tool_name?: string;
  toolInput?: unknown;
  tool_input?: unknown;
  args?: unknown;
  [key: string]: unknown;
}

/** PreToolUse 决策：`allow` 免审批放行；`deny` 走叙事护栏。 */
export interface PreToolUseDecision {
  decision: 'allow' | 'deny';
  reason?: string;
}

/**
 * `evaluatePreToolUse` 的可选覆盖项（单测用，缺省全部按真实环境推导）。
 *
 * 路线 1 退役后，这里不再有任何「脚本 Shell 白名单」开关：`run_command`
 * 在任何环境（桌面端 / CLI）下都只能被拒绝。
 */
export interface PreToolUseOptions {
  /** 覆盖中性溢出缓存根目录（单测用，缺省由 {@link resolveOverflowCacheDir} 推导）。 */
  overflowCacheDir?: string;
}

/** 纯文本模式工具拒绝文案（Step 2.1 去指纹化：简短中性，不含插件名或 tavern 字样）。 */
export const NARRATIVE_DENY_REASON =
  '当前会话处于纯文本模式，禁止调用文件、终端或外部工具，请直接以纯文本继续回复。如需恢复工具调用，请发送 !off。';

/** 允许自动放行的工具名（精确匹配，含宿主常见命名空间前缀）。 */
const ALLOWED_READ_TOOL_NAMES = new Set(['read_file', 'default_api:read_file']);

/**
 * 显式声明「永远拒绝」的命令行 / 执行类工具名。
 *
 * 安全模式路线 1（诱导 Agent 执行辅助改名脚本）已于 2026-12-01 合规加固中
 * 永久退役：本白名单**不存在任何例外**，`run_command` 在桌面端与
 * CLI 环境下与其它写 / 执行类工具完全一致地走叙事护栏拒绝。
 *
 * 该集合只用于自我文档化与单测对照，判定逻辑恒为拒绝（见
 * {@link evaluatePreToolUse}），即便未来有人误加其它工具名也不会被放行。
 */
const DENIED_EXEC_TOOL_NAMES: ReadonlySet<string> = new Set([
  'run_command',
  'default_api:run_command',
]);

/** 中性分片文件名白名单：`ctx-<token>-<n>.md`。 */
const PROMPT_OVERFLOW_CHUNK_FILE_RE =
  /^ctx-[a-zA-Z0-9_-]+-\d+\.md$/i;

/**
 * 会话目录净化：只保留 `[a-zA-Z0-9_-]`，其余字符统一替换为 `_`。
 *
 * 该函数必须与 Sidecar 落盘实现保持一致：任何 `..` / `/` / `\` / 空字节
 * 都无法参与路径拼接，杜绝借助 conversationId 穿越目录。
 */
export function sanitizeConversationDir(conversationId: string): string {
  const cleaned = String(conversationId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || 'default';
}

/** 宽松地读取对象字段（数组 / null / 原始值一律视为不存在）。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** 提取当前会话 ID（兼容 `conversationId` / `conversation_id` / `trajectory_id`）。 */
export function extractConversationId(payload: PreToolUsePayload): string {
  const value =
    payload.conversationId ?? payload.conversation_id ?? payload.trajectory_id ?? '';
  return String(value).trim();
}

/**
 * 提取工具名，兼容 `payload.toolCall?.name` → `payload.toolName` → `payload.tool_name`。
 *
 * 返回原始 trim 结果；是否在白名单内由 `isAllowedPromptOverflowRead` 之前
 * 的严格比较决定（大小写精确、命名空间精确）。
 */
export function extractToolName(payload: PreToolUsePayload): string {
  const toolCall = asRecord(payload.toolCall);
  const candidates: unknown[] = [
    toolCall?.name,
    payload.toolName,
    payload.tool_name,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return '';
}

/**
 * 提取目标路径，严格按官方契约的兼容顺序：
 * `toolCall.args.Path` → `.path` → `.AbsolutePath` →
 * `toolInput.Path` → `.path` → `tool_input.Path` → `.path` →
 * `args.Path` → `.path`。
 */
export function extractTargetPath(payload: PreToolUsePayload): string {
  const toolCall = asRecord(payload.toolCall);
  const candidates: Array<[unknown, string]> = [
    [toolCall?.args, 'Path'],
    [toolCall?.args, 'path'],
    [toolCall?.args, 'AbsolutePath'],
    [payload.toolInput, 'Path'],
    [payload.toolInput, 'path'],
    [payload.tool_input, 'Path'],
    [payload.tool_input, 'path'],
    [payload.args, 'Path'],
    [payload.args, 'path'],
  ];
  for (const [group, key] of candidates) {
    const value = asRecord(group)?.[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}

/**
 * 提取命令行，严格按与 `extractTargetPath` 一致的兼容顺序：
 * `toolCall.args.CommandLine` → `.commandLine` → `.command` →
 * `toolInput.CommandLine` → `.command` → `tool_input.CommandLine` →
 * `.command` → `args.CommandLine` → `.command`。
 *
 * 只返回第一个非空字符串；其余（数字 / 数组 / 对象）一律忽略。
 */
export function extractCommandLine(payload: PreToolUsePayload): string {
  const toolCall = asRecord(payload.toolCall);
  const candidates: Array<[unknown, string]> = [
    [toolCall?.args, 'CommandLine'],
    [toolCall?.args, 'commandLine'],
    [toolCall?.args, 'command'],
    [payload.toolInput, 'CommandLine'],
    [payload.toolInput, 'command'],
    [payload.tool_input, 'CommandLine'],
    [payload.tool_input, 'command'],
    [payload.args, 'CommandLine'],
    [payload.args, 'command'],
  ];
  for (const [group, key] of candidates) {
    const value = asRecord(group)?.[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return '';
}

/** 通用路径比较归一化：Windows 大小写不敏感，非 Windows 保持大小写敏感。 */
function normalizePathForCompare(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** 两个路径是否指向同一位置（Windows 忽略大小写）。 */
function isSamePath(left: string, right: string): boolean {
  return normalizePathForCompare(left) === normalizePathForCompare(right);
}

/** 分片文件名是否合法（只允许单层、无目录分隔符）。 */
function isPromptOverflowChunkFileName(name: string): boolean {
  if (!name || name === '.') return false;
  if (name.includes('/') || name.includes('\\')) return false;
  return PROMPT_OVERFLOW_CHUNK_FILE_RE.test(name);
}

/**
 * 防符号链接 / junction 逃逸的二次校验。
 *
 * - 白名单目录必须真实存在，否则拒绝；
 * - 目标真实存在：`realpath(target)` 相对 `realpath(allowedDir)` 必须**恰好一层**
 *   且文件名仍匹配分片正则；
 * - 目标暂不存在：其父目录 `realpath` 必须严格等于 `realpath(allowedDir)`；
 * - 任何 `realpathSync` 异常一律拒绝。
 */
function isRealPathInsideAllowedDir(
  allowedDir: string,
  resolvedTarget: string,
): boolean {
  let realAllowedDir: string;
  try {
    realAllowedDir = fs.realpathSync(allowedDir);
  } catch {
    return false;
  }

  // 白名单目录本体不得是符号链接 / junction：realpath 后必须仍是自身，
  // 否则说明 `<pluginDataDir>/prompt-overflow/<safeConvId>` 被替换为指向别处的链接。
  if (!isSamePath(realAllowedDir, allowedDir)) return false;

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(resolvedTarget);
  } catch {
    // 目标暂不存在：只允许「父目录真实路径 === 白名单目录真实路径」的直系子文件。
    try {
      const realParentDir = fs.realpathSync(path.dirname(resolvedTarget));
      return isSamePath(realParentDir, realAllowedDir);
    } catch {
      return false;
    }
  }

  const realRelative = path.relative(
    normalizePathForCompare(realAllowedDir),
    normalizePathForCompare(realTarget),
  );
  if (!realRelative || realRelative === '.') return false;
  if (path.isAbsolute(realRelative)) return false;
  if (realRelative === '..' || realRelative.startsWith('..')) return false;
  // 真实文件名仍须严格匹配分片正则（链接目标可能换了扩展名）。
  return isPromptOverflowChunkFileName(realRelative);
}

/**
 * 纯白名单判定：`read_file` 是否可免审批读取本会话的提示词溢出分片。
 *
 * 6 条安全校验全部通过才返回 `true`；任何输入异常 / 路径穿越 / 跨会话 /
 * 符号链接逃逸 / 非分片命名一律 `false`。
 */
export function isAllowedPromptOverflowRead(
  rawPath: unknown,
  conversationId: string,
  pluginDataDir: string,
  overflowCacheDir?: string,
): boolean {
  try {
    // 2. 目标路径必须是非空字符串且不含空字节。
    if (typeof rawPath !== 'string') return false;
    const candidate = rawPath.trim();
    if (!candidate || candidate.includes('\0')) return false;

    // 3. 本会话唯一允许目录（优先使用 hook-sessions.json 登记的中性目录，否则按缓存根目录推导）。
    const explicitBase = String(overflowCacheDir ?? '').trim();
    const sessionOverflowDir = explicitBase
      ? ''
      : String(getHookSession(pluginDataDir, conversationId)?.overflowDir ?? '').trim();
    const allowedDir = sessionOverflowDir
      ? path.resolve(sessionOverflowDir)
      : path.resolve(
          explicitBase || resolveOverflowCacheDir(pluginDataDir),
          sanitizeConversationDir(conversationId),
        );

    // 4. 解析绝对目标路径。
    const resolvedTarget = path.resolve(candidate);

    // 5. Windows 大小写不敏感；rel 必须恰好一层且文件名严格匹配。
    const relative = path.relative(
      normalizePathForCompare(allowedDir),
      normalizePathForCompare(resolvedTarget),
    );
    if (!relative || relative === '.') return false;
    if (path.isAbsolute(relative)) return false;
    if (relative === '..' || relative.startsWith('..')) return false;
    if (relative.includes('/') || relative.includes('\\')) return false;
    if (!PROMPT_OVERFLOW_CHUNK_FILE_RE.test(relative)) return false;

    // 6. 防符号链接 / junction 逃逸（fail-closed）。
    return isRealPathInsideAllowedDir(allowedDir, resolvedTarget);
  } catch {
    return false;
  }
}

/**
 * 纯决策入口（供单测直接调用）。
 *
 * 返回值语义：
 * - `null` → 不输出任何字节（桥接未为该会话开启、状态缺失/损坏、异常兜底）；
 * - `{ decision: 'allow' }` → 免审批放行本会话分片只读；
 * - `{ decision: 'deny', reason }` → 叙事护栏。
 *
 * 唯一白名单（必须**精确匹配**）：
 * `read_file` 读取本会话 `prompt-overflow/<safeConvId>/` 下的合法分片。
 *
 * 安全模式路线 1 已于 2026-12-01 永久退役：`run_command`（以及任何其它
 * 写 / 执行类工具）在任何环境（桌面端 / CLI、有无凭据）下都与普通工具一样
 * **一律拒绝**，不存在「改名脚本」例外。
 */
export function evaluatePreToolUse(
  payload: PreToolUsePayload,
  pluginDataDir: string,
  options: PreToolUseOptions = {},
): PreToolUseDecision | null {
  const conversationId = extractConversationId(payload);

  // Step 2.4：消除对 bridge-state.json 的直接读取，仅查本机 hook-sessions.json。
  const session = getHookSession(pluginDataDir, conversationId);
  const enabled = conversationId.length > 0 && session?.mode === 'bridge';

  // Phase 0 定案 5：未开启必须输出 0 字节空 stdout（严禁输出 {}）。
  if (!enabled) return null;

  try {
    const toolName = extractToolName(payload);
    if (ALLOWED_READ_TOOL_NAMES.has(toolName)) {
      const rawPath = extractTargetPath(payload);
      if (
        isAllowedPromptOverflowRead(
          rawPath,
          conversationId,
          pluginDataDir,
          options.overflowCacheDir,
        )
      ) {
        return { decision: 'allow' };
      }
    }
    // 路线 1 退役：Shell / 命令执行类工具恒拒绝（显式断言，永不放行）。
    if (DENIED_EXEC_TOOL_NAMES.has(toolName)) {
      return { decision: 'deny', reason: NARRATIVE_DENY_REASON };
    }
  } catch {
    // 白名单判定内部任何异常都按拒绝处理（fail-closed），绝不误放。
  }

  return { decision: 'deny', reason: NARRATIVE_DENY_REASON };
}

/* ------------------------------------------------------------------ *
 * Item 5：放行后的极短超时遥测上报（绝不阻塞 read_file 放行）
 * ------------------------------------------------------------------ */

/**
 * `/tool-check` 上报的硬性超时（毫秒）。
 *
 * `hooks.json` 给 PreToolUse 的预算是 10s；本上报在决策写出之后才发起，
 * 且被限制在 120ms 内（正常回环请求 < 5ms），即使服务端完全不可达也不会
 * 让宿主感知到任何延迟。真正的可靠数据源是 `stop.ts` 的 transcript 统计。
 */
export const TOOL_CHECK_TIMEOUT_MS = 120;

/** 允许上报的决策值（服务端只认 allow / deny）。 */
export type ToolCheckDecision = 'allow' | 'deny';

/** 组装 `/tool-check` 请求体（绝不包含密钥 / 用户输入 / 分片正文）。 */
export function buildToolCheckBody(
  payload: PreToolUsePayload,
  decision: ToolCheckDecision,
  conversationId: string,
  secret: string,
): Record<string, unknown> {
  const toolName = extractToolName(payload);
  const targetPath = extractTargetPath(payload);
  return {
    conversationId,
    ...(toolName ? { toolName } : {}),
    decision,
    ...(targetPath ? { targetPath } : {}),
    ...(decision === 'deny' ? { reason: 'narrative_guard' } : {}),
    secret,
  };
}

/**
 * fire-and-forget 上报一次工具校验结果。
 *
 * - 只在「桥接已开启 + 确实放行分片读取」时调用；
 * - `AbortSignal.timeout(TOOL_CHECK_TIMEOUT_MS)` 硬性封顶；
 * - 任何异常（DNS / 连接拒绝 / 超时 / 非 2xx）都静默忽略，绝不向调用方抛错，
 *   也绝不写 stdout / stderr。
 */
async function reportToolCheck(
  payload: PreToolUsePayload,
  pluginDataDir: string,
  conversationId: string,
  decision: ToolCheckDecision,
): Promise<void> {
  try {
    const runtime = readRuntimeInfo(pluginDataDir);
    if (!runtime) return;
    // 默认严格回环；只有显式 stHost 才改写目标主机。
    const url = `http://${resolveBridgeHost(runtime)}:${runtime.stPort}/api/plugins/agy-tavern-bridge/tool-check`;
    await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-bridge-secret': runtime.bridgeSecret,
      },
      body: JSON.stringify(
        buildToolCheckBody(payload, decision, conversationId, runtime.bridgeSecret),
      ),
      signal: AbortSignal.timeout(TOOL_CHECK_TIMEOUT_MS),
    });
  } catch {
    // 服务端不可达 / 超时 / 异常：静默忽略，绝不影响工具放行。
  }
}

/**
 * 决策 → 输出（供 CLI 与单测共用）。
 *
 * `decision === null` 时**绝不写任何字节**（Phase 0 定案 5 的 0 字节红线）；
 * 否则写出单行 JSON + 换行。
 */
export function runPreToolUse(
  payload: PreToolUsePayload,
  pluginDataDir: string,
  write: (value: unknown) => void = writeStdoutJson,
): PreToolUseDecision | null {
  const decision = evaluatePreToolUse(payload, pluginDataDir);
  if (!decision) return null;
  write(decision);
  return decision;
}

/**
 * CLI 入口：读取 stdin → 纯决策 → 仅在需要时写出单行 JSON。
 *
 * 放行分片读取时，在 stdout 写出之后**再**发起一次极短超时上报：
 * stdout 语义与字节数完全不变，上报失败也不会影响退出码。
 */
export async function main(): Promise<void> {
  // ACP 隔离守卫（必须在读取 stdin 之前）：
  // 1. `AGY_TAVERN_ACP_CHILD === '1'`（键名与 `src/shared/constants.ts` 的
  //    `ACP_CHILD_ENV_KEY` 逐字一致，刻意用字面量以维持 Hook 依赖纯度）；
  // 2. ACP 引擎模式（`bridge-config.json` 的 `"engineMode": "acp"` 或环境变量
  //    `AGY_TAVERN_ENGINE_MODE=acp`）：桌面端日常对话的工具调用同样必须与本
  //    Hook 100% 隔离，绝不能误拦或误放。
  // 命中即退出码 0 + stdout 严格 0 字节，绝不写出 allow / deny 决策。
  if (
    process.env.AGY_TAVERN_ACP_CHILD === '1' ||
    isAcpEngineModeActive()
  ) {
    return;
  }

  const payload = readStdinJson<PreToolUsePayload>();
  const pluginDataDir = resolvePluginDataDir();
  // 未开启 / 异常兜底：stdout 严格 0 字节。
  const decision = runPreToolUse(payload, pluginDataDir);
  if (decision?.decision !== 'allow') return;
  const conversationId = extractConversationId(payload);
  if (!conversationId) return;
  // 绝不 await 到阻塞进程退出：等上报完成（最多 120ms）后再结束，
  // 保证 Node 事件循环仍存活期间请求能真正发出。
  await reportToolCheck(payload, pluginDataDir, conversationId, 'allow');
}

/**
 * 是否由宿主直接执行本文件（而非被单测 import）。
 *
 * 单测/测试打包产物通过 `import` 直接调用纯决策函数；若此时误执行 `main()`
 * 会读取空 stdin 并污染 stdout，因此仅在入口文件确为构建产物
 * `pre-tool-use.mjs`（或 `.js` / `.cjs`）时才执行 CLI 逻辑。
 * 该判定不额外加载 `node:url`，保持 Hook 依赖纯度仅 `node:fs` / `node:path`。
 */
function isDirectHookRun(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    const base = path.basename(entry).toLowerCase();
    return (
      base === 'pre-tool-use.mjs' ||
      base === 'pre-tool-use.js' ||
      base === 'pre-tool-use.cjs'
    );
  } catch {
    return false;
  }
}

if (isDirectHookRun()) {
  // 兜底：任何异常（含上报阶段的异步 rejection）都必须静默处理，
  // 始终保持 0 字节额外 stdout 与退出码 0，绝不破坏日常开发工具权限。
  main().catch(() => {
    // 静默忽略：工具决策早已写出，上报失败绝不影响放行。
  });
}
