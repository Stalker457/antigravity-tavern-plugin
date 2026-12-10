/**
 * ACP 纯文本叙事工作区：层 1 PreToolUse 硬拦截 + 层 N 尾部提醒 PreInvocation 投递。
 *
 * 为什么需要独立工作区：
 * `agy acp` 启动后以 `cwd` 作为项目根，会自动加载 `<cwd>/.agents/hooks.json`；
 * 把叙事护栏与尾部提醒挂在工作区内可以做到「物理隔离」——插件自身目录与真实用户
 * 项目目录都不会被写入任何文件，也不会污染 `~/.gemini/` 等宿主路径。
 *
 * 依赖纯度：仅 `node:fs` / `node:path` / `node:crypto`，生成的 `deny-tools.mjs` 与
 * `tail-system-hook.mjs` 同样零第三方依赖（只使用 `node:*` 内置模块）。
 *
 * 日志红线：本模块不输出任何提示词正文，错误消息只携带字节数与路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AcpAgentsMdSyncResult, AcpTailDispatchWriteResult } from './types.js';

/** 叙事工作区目录名（位于 `<baseDir>/acp-workspace`）。 */
export const ACP_WORKSPACE_DIR_NAME = 'acp-workspace';

/** 工作区内的宿主扩展配置目录名。 */
export const ACP_AGENTS_DIR_NAME = '.agents';

/** 工具拒绝脚本文件名。 */
export const ACP_DENY_TOOLS_SCRIPT_NAME = 'deny-tools.mjs';

/** 工作区 hooks 配置文件名。 */
export const ACP_HOOKS_FILE_NAME = 'hooks.json';

/** 叙事护栏的项目级 Hook 名。 */
export const ACP_NARRATIVE_HOOK_NAME = 'acp-narrative-guard';

/** 顶层规则文件名（Layer 0 顶部规则）。 */
export const ACP_AGENTS_MD_FILE_NAME = 'AGENTS.md';

/** `AGENTS.md` 的 UTF-8 字节硬上限（24,000 B）。 */
export const ACP_AGENTS_MD_MAX_BYTES = 24000;

/** 尾部提醒 PreInvocation 脚本文件名。 */
export const ACP_TAIL_HOOK_FILENAME = 'tail-system-hook.mjs';

/** 尾部提醒单轮投递目录名（位于 `<workspaceDir>/.agents/tail-dispatch`）。 */
export const ACP_TAIL_DISPATCH_DIRNAME = 'tail-dispatch';

/** 尾部提醒投递文件的安全前缀（后面恒接 16 位 sha256 摘要）。 */
export const ACP_TAIL_DISPATCH_ID_PREFIX = 'acp-tail-';

/** 尾部提醒 Hook 的命令超时（秒）。 */
export const ACP_TAIL_HOOK_TIMEOUT_SECONDS = 10;

/** 尾部提醒投递文件的默认过期时间（1 小时）。 */
export const ACP_TAIL_DISPATCH_MAX_AGE_MS = 3600_000;

/** 投递 JSON 的 `text` 字段名（与 hook 内嵌解析保持一致）。 */
const TAIL_DISPATCH_TEXT_FIELD = 'text';

/** 统一的工具拒绝文案（中性、不含插件名）。 */
export const NARRATIVE_TOOL_DENY_REASON =
  '当前会话处于纯文本叙事模式，禁止调用文件、终端或外部工具，请直接以纯文本继续回复。';

/**
 * 注入 `session/new` 的叙事护栏提示词。
 *
 * 要求：简洁、中性、不提及任何插件名，只约束「纯文本回复 + 禁止工具」。
 */
export const DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND = [
  '当前会话处于纯文本叙事模式，请遵守以下约定：',
  '1. 只输出叙事正文，不要调用任何文件、终端、命令、网络或外部工具；',
  '2. 不要请求工具授权，也不要在回复里描述工具调用的过程；',
  '3. 如果你已经开始工具调用，请立即中止并改为纯文本继续回复。',
].join('\n');

/**
 * 层 1 的拒绝脚本源码（零第三方依赖）。
 *
 * 契约：宿主通过 stdin 传入工具调用载荷，脚本**无条件**输出
 * `{ decision: 'deny', reason }` 并退出；绝不读取任何环境变量或密钥。
 */
export const ACP_DENY_TOOLS_SCRIPT_SOURCE: string =
  [
    '#!/usr/bin/env node',
    '/**',
    ' * 纯文本叙事模式 PreToolUse 护栏（零第三方依赖）。',
    ' *',
    ' * 宿主把工具调用载荷通过 stdin 传入；本脚本无条件拒绝一切工具调用，',
    ' * 只输出一条 deny 决策。绝不读取、打印任何密钥或对话正文。',
    ' */',
    "const REASON = '" + NARRATIVE_TOOL_DENY_REASON + "';",
    'let emitted = false;',
    'let timer = null;',
    'function emit() {',
    '  if (emitted) return;',
    '  emitted = true;',
    '  try {',
    "    process.stdout.write(JSON.stringify({ decision: 'deny', reason: REASON }) + '\\n');",
    '  } catch {',
    '    // 输出失败也无法继续，静默退出。',
    '  }',
    '}',
    'function finish() {',
    '  if (timer !== null) {',
    '    clearTimeout(timer);',
    '    timer = null;',
    '  }',
    '  emit();',
    '  try {',
    '    process.stdin.destroy();',
    '  } catch {',
    '    // 忽略。',
    '  }',
    '  process.exitCode = 0;',
    '}',
    "process.stdin.on('data', () => {});",
    "process.stdin.on('error', () => {});",
    "process.stdin.on('end', finish);",
    "process.stdin.on('close', finish);",
    '// 兜底：宿主可能不关闭 stdin，超时后直接应答并释放句柄。',
    'timer = setTimeout(finish, 1000);',
  ].join('\n') + '\n';

/**
 * 层 N 的尾部提醒 PreInvocation 脚本源码（零第三方依赖）。
 *
 * 契约（宿主 stdin → stdout）：
 * 1. 读取 stdin 的 JSON 载荷，解析失败立即输出 `{}` 并退出 0；
 * 2. 门控一：仅 `payload.invocationNum === 0` 放行（同轮工具重入幂等）；
 * 3. 门控二：首轮多片分片的前置片（`[上下文分片 ` 开头且不含 `最后部分]`）一律跳过，
 *    只在最后一片触发注入；
 * 4. 门控三：按 `conversationId`（兜底 `conversation_id` / `sessionId`）映射到
 *    `tail-dispatch/<safeId>.json`，仅当本轮存在非空投递文本时注入；
 * 5. 命中输出 `{"injectSteps":[{"systemMessage":{"systemMessage": text}}]}`。
 *
 * 红线：绝不向 stderr 输出任何载荷或提示词正文；任何异常一律 fail-open 输出
 * `{}`，绝不阻塞模型调用。
 */
export const ACP_TAIL_HOOK_SCRIPT_SOURCE: string =
  [
    '#!/usr/bin/env node',
    '/**',
    ' * ACP 尾部提醒 PreInvocation Hook（零第三方依赖）。',
    ' *',
    ' * 宿主把调用载荷通过 stdin 传入；本脚本严格执行三道门控，命中时只输出一条',
    ' * systemMessage 注入步骤，其余情况一律输出 {} 并退出 0。',
    ' * 绝不向 stderr 输出任何载荷或提示词正文。',
    ' */',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { createHash } from 'node:crypto';",
    "import { fileURLToPath } from 'node:url';",
    '',
    'const AGENTS_DIR = path.dirname(fileURLToPath(import.meta.url));',
    "const DISPATCH_DIR = path.join(AGENTS_DIR, 'tail-dispatch');",
    "const DISPATCH_ID_PREFIX = 'acp-tail-';",
    'const MAX_INPUT_BYTES = 4 * 1024 * 1024;',
    'const INPUT_IDLE_TIMEOUT_MS = 1200;',
    '',
    '/** 与 src/acp-driver/workspace-guard.ts 的 sanitizeDispatchSessionId 完全一致。 */',
    'function sanitizeDispatchSessionId(rawId) {',
    "  const value = typeof rawId === 'string' ? rawId.trim() : '';",
    '  return (',
    '    DISPATCH_ID_PREFIX +',
    "    createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)",
    '  );',
    '}',
    '',
    '/** 主字段 conversationId，兜底 conversation_id / sessionId。 */',
    'function pickConversationId(payload) {',
    '  const candidates = [payload.conversationId, payload.conversation_id, payload.sessionId];',
    '  for (const candidate of candidates) {',
    "    if (typeof candidate === 'string' && candidate.trim() !== '') {",
    '      return candidate.trim();',
    '    }',
    '  }',
    "  return '';",
    '}',
    '',
    '/** 读取本轮投递文本；不存在 / 损坏 / 空文本一律返回空串。 */',
    'function readDispatchText(conversationId) {',
    "  const fileName = sanitizeDispatchSessionId(conversationId) + '.json';",
    "  const record = JSON.parse(fs.readFileSync(path.join(DISPATCH_DIR, fileName), 'utf8'));",
    "  if (!record || typeof record !== 'object' || Array.isArray(record)) return '';",
    '  const text = record.text;',
    "  return typeof text === 'string' && text.trim().length > 0 ? text : '';",
    '}',
    '',
    "let buffer = '';",
    'let emitted = false;',
    'let timer = null;',
    '',
    '/** 空闲兜底：宿主长时间不写 stdin 也不关闭时，用已收到内容应答并释放句柄。 */',
    'function scheduleIdleTimer() {',
    '  if (timer !== null) clearTimeout(timer);',
    '  timer = setTimeout(finish, INPUT_IDLE_TIMEOUT_MS);',
    '}',
    '',
    'function emit(payload) {',
    '  if (emitted) return;',
    '  emitted = true;',
    '  if (timer !== null) {',
    '    clearTimeout(timer);',
    '    timer = null;',
    '  }',
    '  try {',
    "    process.stdout.write(payload + '\\n');",
    '  } catch {',
    '    // 输出失败也无法继续，静默结束。',
    '  }',
    '  try {',
    '    process.stdin.destroy();',
    '  } catch {',
    '    // 忽略。',
    '  }',
    '  process.exitCode = 0;',
    '}',
    '',
    'function handle(rawText) {',
    '  let payload;',
    '  try {',
    '    payload = JSON.parse(rawText);',
    '  } catch {',
    "    emit('{}');",
    '    return;',
    '  }',
    "  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {",
    "    emit('{}');",
    '    return;',
    '  }',
    '  // 门控一：仅本轮首次调用放行（严格 === 0，字符串 "0" 与缺失同样拒绝）。',
    '  if (payload.invocationNum !== 0) {',
    "    emit('{}');",
    '    return;',
    '  }',
    '  // 门控二：跳过首轮多片分片的前置片，只在最后一片注入。',
    "  const rawUserInput = payload.lastUserInput ?? payload.userInput ?? '';",
    "  const lastUserInput = typeof rawUserInput === 'string' ? rawUserInput : '';",
    "  if (lastUserInput.trimStart().startsWith('[上下文分片 ') && !lastUserInput.includes('最后部分]')) {",
    "    emit('{}');",
    '    return;',
    '  }',
    '  // 门控三：必须有可精准匹配的对话标识与本轮非空投递文本。',
    '  const conversationId = pickConversationId(payload);',
    '  if (!conversationId) {',
    "    emit('{}');",
    '    return;',
    '  }',
    '  const text = readDispatchText(conversationId);',
    '  if (!text) {',
    "    emit('{}');",
    '    return;',
    '  }',
    "  emit(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }));",
    '}',
    '',
    'function finish() {',
    '  if (emitted) return;',
    '  try {',
    '    handle(buffer);',
    '  } catch {',
    '    // 任何异常（投递文件缺失 / 损坏等）一律 fail-open，绝不阻塞模型调用。',
    '  }',
    "  if (!emitted) emit('{}');",
    '}',
    '',
    'try {',
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    '    if (emitted) return;',
    "    buffer += typeof chunk === 'string' ? chunk : String(chunk);",
    '    scheduleIdleTimer();',
    '    if (buffer.length > MAX_INPUT_BYTES) finish();',
    '  });',
    "  process.stdin.on('end', finish);",
    "  process.stdin.on('close', finish);",
    "  process.stdin.on('error', finish);",
    '  // 兜底：宿主可能不关闭 stdin，空闲超时后用已收到的内容应答并释放句柄。',
    '  scheduleIdleTimer();',
    '} catch {',
    "  emit('{}');",
    '}',
  ].join('\n') + '\n';

/** 单个 PreToolUse Hook 命令条目。 */
export interface AcpNarrativeHookEntry {
  type: 'command';
  command: string;
  timeout: number;
}

/** PreToolUse matcher 分组。 */
export interface AcpNarrativeHookGroup {
  matcher: string;
  hooks: AcpNarrativeHookEntry[];
}

/** 单个 PreInvocation Hook 命令条目（宿主格式为扁平数组）。 */
export interface AcpPreInvocationHookEntry {
  type: 'command';
  command: string;
  timeout: number;
}

/** 工作区单个 Hook 的配置段（保留未知字段，绝不覆盖宿主既有配置）。 */
export interface AcpNarrativeHookSection {
  enabled: boolean;
  PreToolUse: AcpNarrativeHookGroup[];
  PreInvocation?: AcpPreInvocationHookEntry[];
  [key: string]: unknown;
}

/** 工作区 `.agents/hooks.json` 的结构（顶层按 Hook 名分组）。 */
export interface AcpNarrativeHooksConfig {
  [hookName: string]: AcpNarrativeHookSection;
}

/** 构造 PreInvocation 命令条目：路径必须用 JSON.stringify 包裹以兼容 Windows 空格。 */
function buildPreInvocationHookEntry(hookPath: string): AcpPreInvocationHookEntry {
  return {
    type: 'command',
    command: 'node ' + JSON.stringify(hookPath),
    timeout: ACP_TAIL_HOOK_TIMEOUT_SECONDS,
  };
}

/** 构造叙事护栏的完整配置段（PreToolUse 恒在首位）。 */
function buildNarrativeHookSection(
  denyScriptPath: string,
  tailHookPath?: string,
): AcpNarrativeHookSection {
  const denyPath = path.resolve(String(denyScriptPath ?? ''));
  const section: AcpNarrativeHookSection = {
    enabled: true,
    PreToolUse: [
      {
        matcher: '.*',
        hooks: [
          {
            type: 'command',
            command: 'node ' + JSON.stringify(denyPath),
            timeout: 10,
          },
        ],
      },
    ],
  };
  const tailPath = typeof tailHookPath === 'string' ? tailHookPath.trim() : '';
  if (tailPath) {
    section.PreInvocation = [buildPreInvocationHookEntry(path.resolve(tailPath))];
  }
  return section;
}

/**
 * 构造工作区 hooks 配置。
 *
 * 关键点：命令必须用 `JSON.stringify(scriptPath)` 包住绝对路径，
 * 否则 Windows 上含空格或反斜杠的路径会被宿主 shell 拆坏。
 *
 * `tailHookPath` 可选：传入时额外注册 `PreInvocation` 尾部提醒 Hook，
 * 不传时行为与历史版本 100% 一致（既有测试依赖这一点）。
 */
export function buildAcpNarrativeHooksConfig(
  denyScriptPath: string,
  tailHookPath?: string,
): AcpNarrativeHooksConfig {
  return {
    [ACP_NARRATIVE_HOOK_NAME]: buildNarrativeHookSection(denyScriptPath, tailHookPath),
  };
}

/* ------------------------------------------------------------------ *
 * 工作区路径与原子写入
 * ------------------------------------------------------------------ */

/** 归一化工作区绝对路径；非法参数抛出明确错误。 */
function resolveWorkspaceRoot(workspaceDir: string): string {
  const raw = typeof workspaceDir === 'string' ? workspaceDir.trim() : '';
  if (!raw) {
    throw new Error('需要合法的 workspaceDir');
  }
  return path.resolve(raw);
}

/** 归一化投递用的 sessionId：去首尾空白，空串表示非法。 */
function normalizeDispatchSessionKey(sessionId: string): string {
  return typeof sessionId === 'string' ? sessionId.trim() : '';
}

/** 随机临时文件后缀，避免同进程并发写同名临时文件。 */
function randomSuffix(): string {
  return randomBytes(4).toString('hex');
}

/**
 * 原子写入：同目录临时文件 → rename 覆盖目标。
 *
 * Windows 上目标被杀毒 / 索引服务短暂占用时 rename 会失败，退化为
 * 「同目录 copyFileSync 覆盖」同样保证不会写出半截内容。
 */
function writeFileAtomic(filePath: string, content: string, mode?: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, '.tmp-' + String(process.pid) + '-' + randomSuffix());
  try {
    if (mode === undefined) {
      fs.writeFileSync(tempPath, content, 'utf8');
    } else {
      fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode });
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    let copied = false;
    try {
      fs.copyFileSync(tempPath, filePath);
      copied = true;
    } catch {
      // 复制同样失败：抛原始错误（只带错误码，不含正文）。
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // 忽略临时文件清理失败。
    }
    if (!copied) throw error;
  }
}

/** 内容一致时跳过写入，保证幂等且不抖动 mtime。 */
function writeFileIfChanged(filePath: string, content: string, mode?: number): void {
  try {
    if (fs.readFileSync(filePath, 'utf8') === content) return;
  } catch {
    // 文件不存在或不可读：继续写入。
  }
  writeFileAtomic(filePath, content, mode);
}

/** 读取 JSON；文件缺失或损坏一律返回 null（调用方按空配置重建）。 */
function readJsonIfAny(filePath: string): unknown {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed;
  } catch {
    return null;
  }
}

/** 判断值是否为普通对象（排除 null 与数组）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 命令是否指向目标脚本（绝对路径优先，其次同名脚本，杜绝重复注册）。 */
function commandTargetsScript(command: unknown, scriptPath: string): boolean {
  if (typeof command !== 'string' || !command) return false;
  if (command.includes(scriptPath)) return true;
  return command.includes(path.basename(scriptPath));
}

/** 移除 PreToolUse 分组中指向目标脚本的条目，保留其余条目与分组。 */
function stripGroupsForScript(
  groups: unknown,
  scriptPath: string,
): AcpNarrativeHookGroup[] {
  if (!Array.isArray(groups)) return [];
  const kept: AcpNarrativeHookGroup[] = [];
  for (const group of groups) {
    if (!isPlainObject(group)) continue;
    const hooks = group.hooks;
    if (!Array.isArray(hooks)) continue;
    const survivors = hooks.filter((hook) => {
      if (!isPlainObject(hook)) return true;
      return !commandTargetsScript(hook.command, scriptPath);
    });
    if (survivors.length === 0) continue;
    kept.push({ ...(group as unknown as AcpNarrativeHookGroup), hooks: survivors as AcpNarrativeHookEntry[] });
  }
  return kept;
}

/** 移除 PreInvocation 中指向目标脚本的条目，保留其余条目。 */
function stripPreInvocationEntries(
  entries: unknown,
  scriptPath: string,
): AcpPreInvocationHookEntry[] {
  if (!Array.isArray(entries)) return [];
  const kept: AcpPreInvocationHookEntry[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    if (commandTargetsScript(entry.command, scriptPath)) continue;
    kept.push(entry as unknown as AcpPreInvocationHookEntry);
  }
  return kept;
}

/**
 * 合并既有 hooks 配置与叙事护栏配置。
 *
 * 契约：
 * - 既有 `PreToolUse` 分组（含用户自定义）完整保留，我们的组恒在首位；
 * - 既有 `PreInvocation` 条目完整保留，我们的条目追加在末尾；
 * - 同一脚本绝不重复注册（按命令路径 / 文件名去重），重复调用幂等；
 * - 未知顶层 Hook 与未知字段原样保留，绝不静默吞掉宿主配置。
 */
export function mergeAcpNarrativeHooksConfig(
  existing: unknown,
  denyScriptPath: string,
  tailHookPath: string,
): AcpNarrativeHooksConfig {
  const denyPath = path.resolve(String(denyScriptPath ?? ''));
  const tailPath = path.resolve(String(tailHookPath ?? ''));
  const canonical = buildNarrativeHookSection(denyPath, tailPath);

  const config: Record<string, unknown> = isPlainObject(existing) ? { ...existing } : {};
  const current = isPlainObject(config[ACP_NARRATIVE_HOOK_NAME])
    ? (config[ACP_NARRATIVE_HOOK_NAME] as Record<string, unknown>)
    : {};

  const section: AcpNarrativeHookSection = {
    ...current,
    enabled: true,
    PreToolUse: [
      ...canonical.PreToolUse,
      ...stripGroupsForScript(current.PreToolUse, denyPath),
    ],
    PreInvocation: [
      ...stripPreInvocationEntries(current.PreInvocation, tailPath),
      ...(canonical.PreInvocation ?? []),
    ],
  };
  config[ACP_NARRATIVE_HOOK_NAME] = section;
  return config as AcpNarrativeHooksConfig;
}

/**
 * 幂等创建 ACP 叙事工作区。
 *
 * 产物：
 * - `<workspaceDir>/.agents/deny-tools.mjs`：PreToolUse 无条件拒绝工具调用；
 * - `<workspaceDir>/.agents/tail-system-hook.mjs`：PreInvocation 尾部提醒注入；
 * - `<workspaceDir>/.agents/tail-dispatch/`：单轮投递目录；
 * - `<workspaceDir>/.agents/hooks.json`：上述两个 Hook 的合并注册。
 *
 * 返回工作区绝对路径（作为 `session/new` 与 `session/resume` 的 `cwd`）。
 */
export function ensureAcpNarrativeWorkspace(baseDir: string): string {
  const raw = typeof baseDir === 'string' ? baseDir.trim() : '';
  if (!raw) {
    throw new Error('ensureAcpNarrativeWorkspace 需要合法的 baseDir');
  }
  const root = path.resolve(raw);
  const workspaceDir = path.join(root, ACP_WORKSPACE_DIR_NAME);
  const agentsDir = path.join(workspaceDir, ACP_AGENTS_DIR_NAME);
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(path.join(agentsDir, ACP_TAIL_DISPATCH_DIRNAME), { recursive: true });

  const denyScriptPath = path.join(agentsDir, ACP_DENY_TOOLS_SCRIPT_NAME);
  const tailHookPath = path.join(agentsDir, ACP_TAIL_HOOK_FILENAME);
  const hooksPath = path.join(agentsDir, ACP_HOOKS_FILE_NAME);

  writeFileIfChanged(denyScriptPath, ACP_DENY_TOOLS_SCRIPT_SOURCE);
  writeFileIfChanged(tailHookPath, ACP_TAIL_HOOK_SCRIPT_SOURCE);

  const merged = mergeAcpNarrativeHooksConfig(
    readJsonIfAny(hooksPath),
    denyScriptPath,
    tailHookPath,
  );
  writeFileIfChanged(hooksPath, JSON.stringify(merged, null, 2) + '\n');
  return workspaceDir;
}

/**
 * 工作区守卫初始化别名。
 *
 * 保留既有 `ensureAcpNarrativeWorkspace` 签名不变，同时提供上游统一引用的
 * 两个别名，避免不同调用方各自猜测入口名。
 */
export const ensureAcpWorkspaceGuard: (baseDir: string) => string = ensureAcpNarrativeWorkspace;

/** 同 `ensureAcpWorkspaceGuard`，保留更短的通用别名。 */
export const ensureWorkspaceGuard: (baseDir: string) => string = ensureAcpNarrativeWorkspace;

/* ------------------------------------------------------------------ *
 * Layer 0：AGENTS.md 原子同步
 * ------------------------------------------------------------------ */

/** 归一化字节上限；非法值一律回落默认 24,000 B。 */
function normalizeMaxBytes(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw);
  }
  return ACP_AGENTS_MD_MAX_BYTES;
}

/**
 * 原子同步 `<workspaceDir>/AGENTS.md`。
 *
 * 契约：
 * - `content` 的 UTF-8 字节数超过 `maxBytes`（默认 24,000 B）立即抛错，
 *   错误消息只包含字节数与上限，绝不包含正文；
 * - `content.trim()` 为空时物理删除磁盘文件（留空即什么都不写）；
 * - 否则以同目录临时文件 + rename 原子写入（`0o600`）。
 */
export function syncWorkspaceAgentsMd(
  workspaceDir: string,
  content: string,
  maxBytes: number = ACP_AGENTS_MD_MAX_BYTES,
): AcpAgentsMdSyncResult {
  const root = resolveWorkspaceRoot(workspaceDir);
  const raw = typeof content === 'string' ? content : '';
  const limit = normalizeMaxBytes(maxBytes);
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > limit) {
    throw new Error(
      'AGENTS.md exceeds max UTF-8 byte limit (' + String(bytes) + ' > ' + String(limit) + ')',
    );
  }
  const filePath = path.join(root, ACP_AGENTS_MD_FILE_NAME);
  if (raw.trim().length === 0) {
    const existed = fs.existsSync(filePath);
    try {
      fs.rmSync(filePath, { force: true });
    } catch (error) {
      // 只回显错误码，绝不回显任何正文。
      throw new Error('AGENTS.md 删除失败 code=' + describeFsErrorCode(error));
    }
    return { written: false, deleted: existed, bytes: 0, path: filePath };
  }
  writeFileAtomic(filePath, raw, 0o600);
  return { written: true, deleted: false, bytes, path: filePath };
}

/** 只保留文件系统错误码，绝不回显路径外的任何内容。 */
function describeFsErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const code = (error as Record<string, unknown>).code;
  return typeof code === 'string' && code.trim() ? code.trim().slice(0, 64) : 'UNKNOWN';
}

/* ------------------------------------------------------------------ *
 * Layer N：尾部提醒单轮投递（读写 / 清理）
 * ------------------------------------------------------------------ */

/**
 * 把 `sessionId` 映射成安全的投递文件名主体。
 *
 * 算法必须与 `tail-system-hook.mjs` 内嵌实现完全一致：
 * 安全前缀 + `sha256(sessionId.trim())` 的前 16 位十六进制摘要。
 * 摘要只含 `[0-9a-f]`，天然杜绝路径穿越与不同会话碰撞。
 */
export function sanitizeDispatchSessionId(sessionId: string): string {
  const value = normalizeDispatchSessionKey(sessionId);
  const digest = createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
  return ACP_TAIL_DISPATCH_ID_PREFIX + digest;
}

/** 尾部提醒投递目录绝对路径（`<workspaceDir>/.agents/tail-dispatch`）。 */
export function getTailDispatchDir(workspaceDir: string): string {
  const root = resolveWorkspaceRoot(workspaceDir);
  return path.join(root, ACP_AGENTS_DIR_NAME, ACP_TAIL_DISPATCH_DIRNAME);
}

/** 单轮投递文件绝对路径；`sessionId` 非法时抛出明确错误。 */
export function getTailDispatchFilePath(workspaceDir: string, sessionId: string): string {
  const dir = getTailDispatchDir(workspaceDir);
  const sessionKey = normalizeDispatchSessionKey(sessionId);
  if (!sessionKey) {
    throw new Error('tail dispatch 需要合法 sessionId');
  }
  return path.join(dir, sanitizeDispatchSessionId(sessionKey) + '.json');
}

/**
 * 原子写入单轮尾部提醒投递文件。
 *
 * 契约：
 * - `text` 为空白时等价于清理，返回 `{ written: false, bytes: 0 }`；
 * - 否则以 `0o600` 原子写入 `{ sessionId, text, updatedAt }`；
 * - 返回值里的 `bytes` 是落盘 JSON 的 UTF-8 字节数（不含正文的日志安全口径）。
 */
export function writeTailDispatch(
  workspaceDir: string,
  sessionId: string,
  text: string,
): AcpTailDispatchWriteResult {
  const filePath = getTailDispatchFilePath(workspaceDir, sessionId);
  const raw = typeof text === 'string' ? text : '';
  if (raw.trim().length === 0) {
    clearTailDispatch(workspaceDir, sessionId);
    return { path: filePath, written: false, bytes: 0 };
  }
  const sessionKey = normalizeDispatchSessionKey(sessionId);
  const payload = JSON.stringify({
    sessionId: sessionKey,
    [TAIL_DISPATCH_TEXT_FIELD]: raw,
    updatedAt: Date.now(),
  });
  const bytes = Buffer.byteLength(payload, 'utf8');
  writeFileAtomic(filePath, payload, 0o600);
  return { path: filePath, written: true, bytes };
}

/**
 * 静默清理单轮投递文件。
 *
 * 返回是否真的删掉了文件；任何异常（含 ENOENT、非法参数）一律吸收为 `false`，
 * 绝不向调用方抛出，确保 `finally` 清理路径永远安全。
 */
export function clearTailDispatch(workspaceDir: string, sessionId: string): boolean {
  try {
    const filePath = getTailDispatchFilePath(workspaceDir, sessionId);
    if (!fs.existsSync(filePath)) return false;
    fs.rmSync(filePath, { force: true });
    return !fs.existsSync(filePath);
  } catch {
    return false;
  }
}

/** 校验投递文件结构是否完整（损坏或异常残留一律视为可清理）。 */
function isHealthyDispatchFile(filePath: string): boolean {
  const parsed = readJsonIfAny(filePath);
  if (!isPlainObject(parsed)) return false;
  const sessionId = parsed.sessionId;
  const text = parsed.text;
  const updatedAt = parsed.updatedAt;
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return false;
  if (typeof text !== 'string' || text.trim().length === 0) return false;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return false;
  return true;
}

/**
 * 清理超龄或异常残留的投递文件。
 *
 * - 超龄：`mtime` 距今超过 `maxAgeMs`（默认 1 小时）；
 * - 异常残留：`.json` 结构损坏、必备字段缺失，或同目录残留的 `.tmp-` 临时文件；
 * - 全程安全容错：目录缺失 / 单个文件失败都只影响对应条目，绝不抛出。
 *
 * 返回实际删除的文件数量（不包含任何正文）。
 */
export function cleanupStaleTailDispatches(
  workspaceDir: string,
  maxAgeMs: number = ACP_TAIL_DISPATCH_MAX_AGE_MS,
): number {
  const limit =
    typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs) && maxAgeMs >= 0
      ? Math.trunc(maxAgeMs)
      : ACP_TAIL_DISPATCH_MAX_AGE_MS;
  let dir: string;
  let entries: fs.Dirent[];
  try {
    dir = getTailDispatchDir(workspaceDir);
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // 非法工作区 / 目录缺失 / 不可读：安全返回 0，绝不抛出。
    return 0;
  }
  const now = Date.now();
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const isDispatch = name.endsWith('.json');
    const isTemp = name.startsWith('.tmp-');
    if (!isDispatch && !isTemp) continue;
    const filePath = path.join(dir, name);
    try {
      const stat = fs.statSync(filePath);
      const age = now - stat.mtimeMs;
      let stale = !Number.isFinite(age) || age > limit;
      if (!stale && isDispatch) {
        stale = !isHealthyDispatchFile(filePath);
      }
      if (!stale) continue;
      fs.rmSync(filePath, { force: true });
      removed += 1;
    } catch {
      // 单个文件失败不影响其它清理。
    }
  }
  return removed;
}
