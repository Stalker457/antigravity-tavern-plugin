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
import {
  TOOL_PROMPT_NATIVE_SKILL_PREFIX,
  TOOL_PROMPT_SKILL_FILE_NAME,
  formatToolPromptSkillDocument,
  resolveToolPromptMode,
  resolveToolPromptReadPolicy,
  type ToolPromptExposureMode,
  type ToolPromptReadPolicy,
} from '../shared/prompt-layers.js';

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

/** 按需工具提示词只读库目录名（位于 `<workspaceDir>/prompt-library`）。 */
export const ACP_PROMPT_LIBRARY_DIR_NAME = 'prompt-library';

/** 按需工具提示词全局作用域子目录名。 */
export const ACP_PROMPT_LIBRARY_GLOBAL_SCOPE = 'global';

/** 按需工具提示词单对话作用域子目录前缀（后接 16 位 sha256 摘要）。 */
export const ACP_PROMPT_LIBRARY_CHAT_PREFIX = 'chat-';

/** 原生 Skill 目录名（位于 `<workspaceDir>/.agents/skills`）。 */
export const ACP_SKILLS_DIR_NAME = 'skills';

/** 原生 Skill / SKILL.md 封装文件名。 */
export const ACP_SKILL_FILE_NAME = TOOL_PROMPT_SKILL_FILE_NAME;

/** 插件托管的原生 Skill 目录前缀（仅管理本前缀，绝不碰用户自建 skill）。 */
export const ACP_MANAGED_SKILL_PREFIX = TOOL_PROMPT_NATIVE_SKILL_PREFIX;

/** 单条工具提示词安全 ID 正则（与共享层 `sanitizeToolPromptId` 严格一致）。 */
const TOOL_PROMPT_SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

/** 托管原生 Skill 目录名正则（`agy-tp-<safeId>`）。 */
const MANAGED_SKILL_DIR_RE = new RegExp(
  '^' + ACP_MANAGED_SKILL_PREFIX + '[a-zA-Z0-9_-]{1,80}$',
);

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
 * 会话层内置叙事护栏的工具放行模式：
 * - `'none'`：未启用任何工具提示词，保持原样 3 行严格禁工具护栏；
 * - `'always'`：已启用工具提示词且策略为强制读取（默认），要求首读前先调用 `read_file`；
 * - `'on_demand'`：已启用工具提示词且策略为按需读取，允许在任务相关时调用白名单 `read_file`。
 */
export type NarrativeToolGuardrailMode = 'none' | 'always' | 'on_demand';

/** 启用工具提示词（强制读取模式）时的叙事护栏：消除与 AGENTS.md / 原生 Skill 的指令冲突。 */
export const DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_MANDATORY_TOOLS = [
  '当前会话处于纯文本叙事模式，请遵守以下约定：',
  '1. 严格禁止调用写入、编辑、终端、网络及其他外部工具；唯一允许且必须执行的例外是：若当前会话上下文中尚未读取 AGENTS.md 必读目录或已加载的 agy-tp-* Skill 对应的只读规范文件，必须在输出任何叙事正文或结构标签（如 <build>）之前，先调用 read_file 读取全部对应只读规范文件（可一次并行读取多条），读完后再严格遵循规范输出纯文本叙事正文；',
  '2. 同一会话内已读取过的规范文件无需重复读取，不要在回复里提及文件或工具调用过程；',
  '3. 除上述只读规范文件的 read_file 外，禁止调用或请求任何其他工具授权。',
].join('\n');

/** 启用工具提示词（按需读取模式）时的叙事护栏：显式豁免白名单只读 read_file。 */
export const DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_ON_DEMAND_TOOLS = [
  '当前会话处于纯文本叙事模式，请遵守以下约定：',
  '1. 严格禁止调用写入、编辑、终端、网络及其他外部工具；唯一允许的例外是：当当前剧情或回复任务需要 AGENTS.md 目录或已加载的 agy-tp-* Skill 对应的只读参考规范时，允许调用 read_file 读取对应只读文件（可一次并行读取多条），读完后直接输出纯文本叙事正文；',
  '2. 不要在回复里提及文件或工具调用过程；',
  '3. 除上述只读规范文件的 read_file 外，禁止调用或请求任何其他工具授权。',
].join('\n');

/** 按工具放行模式解析内置叙事护栏正文（`'none'` / 缺省恒返回原样 `DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND`）。 */
export function resolveNarrativeSystemPromptGuardrail(
  mode?: NarrativeToolGuardrailMode,
): string {
  if (mode === 'always') return DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_MANDATORY_TOOLS;
  if (mode === 'on_demand') return DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_ON_DEMAND_TOOLS;
  return DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND;
}

/**
 * 层 1 的 PreToolUse 护栏脚本源码（零第三方依赖）。
 *
 * 契约：宿主通过 stdin 传入工具调用载荷：
 * - 默认 fail-closed 输出 `{ decision: 'deny', reason }`；
 * - 唯一例外：工具名精确为 `read_file` / `default_api:read_file`，且目标路径经
 *   `path.resolve` + `fs.realpathSync` 严格两层白名单校验，落在
 *   `<workspaceDir>/prompt-library/<scopeDir>/<safeId>.md` 且真实存在（非目录、
 *   无 `..`、无符号链接/junction 逃逸）时，输出 `{ decision: 'allow' }`；
 * - 绝不读取任何环境变量/密钥，绝不向 stderr 输出正文或路径片段。
 */
export const ACP_DENY_TOOLS_SCRIPT_SOURCE: string =
  [
    '#!/usr/bin/env node',
    '/**',
    ' * 纯文本叙事模式 PreToolUse 护栏（零第三方依赖）。',
    ' *',
    ' * 默认拒绝一切工具调用；仅对 prompt-library 下真实存在的白名单 .md 的 read_file',
    ' * 返回 allow。绝不读取、打印任何密钥、路径片段或对话正文。',
    ' */',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    '',
    "const REASON = '" + NARRATIVE_TOOL_DENY_REASON + "';",
    'const AGENTS_DIR = path.dirname(fileURLToPath(import.meta.url));',
    "const WORKSPACE_DIR = path.resolve(AGENTS_DIR, '..');",
    "const LIBRARY_DIR = path.join(WORKSPACE_DIR, '" + ACP_PROMPT_LIBRARY_DIR_NAME + "');",
    "const SKILLS_DIR = path.join(AGENTS_DIR, '" + ACP_SKILLS_DIR_NAME + "');",
    "const ALLOWED_READ_TOOLS = new Set(['read_file', 'default_api:read_file']);",
    'const SCOPE_DIR_RE = /^(?:global|chat-[0-9a-f]{16})$/;',
    'const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;',
    'const SAFE_MD_FILE_RE = /^[a-zA-Z0-9_-]{1,80}\\.md$/;',
    "const MANAGED_SKILL_DIR_RE = /^" + ACP_MANAGED_SKILL_PREFIX + "[a-zA-Z0-9_-]{1,80}$/;",
    "const SKILL_FILE_NAME = '" + ACP_SKILL_FILE_NAME + "';",
    'const MAX_INPUT_BYTES = 4 * 1024 * 1024;',
    'const INPUT_IDLE_TIMEOUT_MS = 1000;',
    '',
    'function asRecord(value) {',
    "  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;",
    '}',
    'function normalizeForCompare(p) {',
    "  return process.platform === 'win32' ? p.toLowerCase() : p;",
    '}',
    'function isSamePath(a, b) {',
    '  return normalizeForCompare(a) === normalizeForCompare(b);',
    '}',
    'function extractToolName(payload) {',
    '  const tc = asRecord(payload.toolCall);',
    '  const candidates = [tc?.name, payload.toolName, payload.tool_name];',
    '  for (const c of candidates) {',
    "    if (typeof c === 'string' && c.trim()) return c.trim();",
    '  }',
    "  return '';",
    '}',
    'function extractTargetPath(payload) {',
    '  const tc = asRecord(payload.toolCall);',
    '  const groups = [tc?.args, tc?.arguments, payload.toolInput, payload.tool_input, payload.args];',
    "  const keys = ['Path', 'path', 'AbsolutePath', 'file_path', 'filePath'];",
    '  for (const g of groups) {',
    '    const rec = asRecord(g);',
    '    if (!rec) continue;',
    '    for (const k of keys) {',
    '      const v = rec[k];',
    "      if (typeof v === 'string' && v.length > 0) return v;",
    '    }',
    '  }',
    "  return '';",
    '}',
    'function isAllowedPromptLibraryRead(rawTarget) {',
    "  if (typeof rawTarget !== 'string' || !rawTarget.trim() || rawTarget.includes('\\u0000')) return false;",
    '  const resolvedTarget = path.resolve(rawTarget);',
    '  const relLib = path.relative(LIBRARY_DIR, resolvedTarget);',
    "  if (relLib && relLib !== '.' && !relLib.startsWith('..') && !path.isAbsolute(relLib)) {",
    '    const parts = relLib.split(path.sep);',
    '    if (parts.length === 2) {',
    '      const [scopeDirName, fileName] = parts;',
    '      if (!SCOPE_DIR_RE.test(scopeDirName) || !SAFE_MD_FILE_RE.test(fileName)) return false;',
    '      try {',
    '        const realWorkspace = fs.realpathSync(WORKSPACE_DIR);',
    "        const expectedLib = path.join(realWorkspace, '" + ACP_PROMPT_LIBRARY_DIR_NAME + "');",
    '        const realLib = fs.realpathSync(LIBRARY_DIR);',
    '        if (!isSamePath(realLib, expectedLib)) return false;',
    '        const expectedScope = path.join(realLib, scopeDirName);',
    '        const realScope = fs.realpathSync(path.join(LIBRARY_DIR, scopeDirName));',
    '        if (!isSamePath(realScope, expectedScope)) return false;',
    '        const realTarget = fs.realpathSync(resolvedTarget);',
    '        const expectedTarget = path.join(realScope, fileName);',
    '        if (!isSamePath(realTarget, expectedTarget)) return false;',
    '        return fs.statSync(realTarget).isFile();',
    '      } catch {',
    '        return false;',
    '      }',
    '    }',
    '    if (parts.length === 3) {',
    '      const [scopeDirName, itemDirName, fileName] = parts;',
    '      if (!SCOPE_DIR_RE.test(scopeDirName) || !SAFE_ID_RE.test(itemDirName) || fileName !== SKILL_FILE_NAME) return false;',
    '      try {',
    '        const realWorkspace = fs.realpathSync(WORKSPACE_DIR);',
    "        const expectedLib = path.join(realWorkspace, '" + ACP_PROMPT_LIBRARY_DIR_NAME + "');",
    '        const realLib = fs.realpathSync(LIBRARY_DIR);',
    '        if (!isSamePath(realLib, expectedLib)) return false;',
    '        const expectedScope = path.join(realLib, scopeDirName);',
    '        const realScope = fs.realpathSync(path.join(LIBRARY_DIR, scopeDirName));',
    '        if (!isSamePath(realScope, expectedScope)) return false;',
    '        const expectedItemDir = path.join(realScope, itemDirName);',
    '        const realItemDir = fs.realpathSync(path.join(LIBRARY_DIR, scopeDirName, itemDirName));',
    '        if (!isSamePath(realItemDir, expectedItemDir)) return false;',
    '        const realTarget = fs.realpathSync(resolvedTarget);',
    '        const expectedTarget = path.join(realItemDir, fileName);',
    '        if (!isSamePath(realTarget, expectedTarget)) return false;',
    '        return fs.statSync(realTarget).isFile();',
    '      } catch {',
    '        return false;',
    '      }',
    '    }',
    '    return false;',
    '  }',
    '  const relSkills = path.relative(SKILLS_DIR, resolvedTarget);',
    "  if (relSkills && relSkills !== '.' && !relSkills.startsWith('..') && !path.isAbsolute(relSkills)) {",
    '    const parts = relSkills.split(path.sep);',
    '    if (parts.length !== 2) return false;',
    '    const [skillDirName, fileName] = parts;',
    '    if (!MANAGED_SKILL_DIR_RE.test(skillDirName) || fileName !== SKILL_FILE_NAME) return false;',
    '    try {',
    '      const realWorkspace = fs.realpathSync(WORKSPACE_DIR);',
    "      const expectedAgents = path.join(realWorkspace, '" + ACP_AGENTS_DIR_NAME + "');",
    '      const realAgents = fs.realpathSync(AGENTS_DIR);',
    '      if (!isSamePath(realAgents, expectedAgents)) return false;',
    "      const expectedSkills = path.join(realAgents, '" + ACP_SKILLS_DIR_NAME + "');",
    '      const realSkills = fs.realpathSync(SKILLS_DIR);',
    '      if (!isSamePath(realSkills, expectedSkills)) return false;',
    '      const expectedSkillDir = path.join(realSkills, skillDirName);',
    '      const realSkillDir = fs.realpathSync(path.join(SKILLS_DIR, skillDirName));',
    '      if (!isSamePath(realSkillDir, expectedSkillDir)) return false;',
    '      const realTarget = fs.realpathSync(resolvedTarget);',
    '      const expectedTarget = path.join(realSkillDir, fileName);',
    '      if (!isSamePath(realTarget, expectedTarget)) return false;',
    '      return fs.statSync(realTarget).isFile();',
    '    } catch {',
    '      return false;',
    '    }',
    '  }',
    '  return false;',
    '}',
    'function evaluate(rawText) {',
    '  let payload;',
    '  try {',
    '    payload = JSON.parse(rawText);',
    '  } catch {',
    '    return false;',
    '  }',
    '  const rec = asRecord(payload);',
    '  if (!rec) return false;',
    '  const toolName = extractToolName(rec);',
    '  if (!ALLOWED_READ_TOOLS.has(toolName)) return false;',
    '  const targetPath = extractTargetPath(rec);',
    '  if (!targetPath) return false;',
    '  return isAllowedPromptLibraryRead(targetPath);',
    '}',
    '',
    "let buffer = '';",
    'let emitted = false;',
    'let timer = null;',
    'function scheduleTimer() {',
    '  if (timer !== null) clearTimeout(timer);',
    '  timer = setTimeout(finish, INPUT_IDLE_TIMEOUT_MS);',
    '}',
    'function emit(allow) {',
    '  if (emitted) return;',
    '  emitted = true;',
    '  if (timer !== null) {',
    '    clearTimeout(timer);',
    '    timer = null;',
    '  }',
    '  try {',
    '    const out = allow',
    "      ? JSON.stringify({ decision: 'allow' })",
    "      : JSON.stringify({ decision: 'deny', reason: REASON });",
    "    process.stdout.write(out + '\\n');",
    '  } catch {',
    '    // 输出失败也无法继续，静默退出。',
    '  }',
    '  try {',
    '    process.stdin.destroy();',
    '  } catch {',
    '    // 忽略。',
    '  }',
    '  process.exitCode = 0;',
    '}',
    'function finish() {',
    '  if (emitted) return;',
    '  let allow = false;',
    '  try {',
    '    allow = evaluate(buffer);',
    '  } catch {',
    '    allow = false;',
    '  }',
    '  emit(allow);',
    '}',
    'try {',
    "  process.stdin.setEncoding('utf8');",
    "  process.stdin.on('data', (chunk) => {",
    '    if (emitted) return;',
    "    buffer += typeof chunk === 'string' ? chunk : String(chunk);",
    '    scheduleTimer();',
    '    if (buffer.length > MAX_INPUT_BYTES) finish();',
    '  });',
    "  process.stdin.on('end', finish);",
    "  process.stdin.on('close', finish);",
    "  process.stdin.on('error', finish);",
    '  // 兜底：宿主可能不关闭 stdin，超时后直接应答并释放句柄。',
    '  scheduleTimer();',
    '} catch {',
    '  emit(false);',
    '}',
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

/* ------------------------------------------------------------------ *
 * 第 4 区：按需工具提示词库（`<workspaceDir>/prompt-library/`）
 * ------------------------------------------------------------------ */

/** 单条待落盘工具提示词（调用方传入已完成安全 ID 归一化与启停筛选的条目）。 */
export interface SyncWorkspaceToolPromptsItem {
  id: string;
  content: string;
  /** 可选条目标题（`skill_format` / `native_skill` 模式生成 YAML frontmatter 时使用）。 */
  name?: string;
  /** 可选触发说明（`skill_format` / `native_skill` 模式生成 YAML frontmatter 时使用）。 */
  description?: string;
}

/** 同步某作用域工具提示词目录后的脱敏统计结果（不含任何正文）。 */
export interface SyncWorkspaceToolPromptsResult {
  scopeDir: string;
  writtenCount: number;
  deletedCount: number;
  activeCount: number;
}

/** 同步工作区工具提示词的可选参数。 */
export interface SyncWorkspaceToolPromptsOptions {
  preserveExistingIds?: ReadonlySet<string>;
  /** 暴露模式（缺省 `'standard'`，保持向后兼容）。 */
  mode?: ToolPromptExposureMode;
  /** 读取策略（缺省 `'always'`，决定 `SKILL.md` YAML frontmatter 的 description 语义）。 */
  readPolicy?: ToolPromptReadPolicy;
  /**
   * 非 `native_skill` 模式下是否同时清理工作区 `.agents/skills/agy-tp-*` 托管目录。
   * 默认 `false`（兼容单测只调局部 scope），由 Store 同步活跃作用域时显式传 `true`。
   */
  cleanNativeSkills?: boolean;
}

/** 工具提示词库根目录绝对路径（`<workspaceDir>/prompt-library`）。 */
export function resolvePromptLibraryDir(workspaceDir: string): string {
  const root = resolveWorkspaceRoot(workspaceDir);
  return path.join(root, ACP_PROMPT_LIBRARY_DIR_NAME);
}

/** 工作区原生 Skill 根目录绝对路径（`<workspaceDir>/.agents/skills`）。 */
export function resolveManagedSkillsDir(workspaceDir: string): string {
  const root = resolveWorkspaceRoot(workspaceDir);
  return path.join(root, ACP_AGENTS_DIR_NAME, ACP_SKILLS_DIR_NAME);
}

/** 计算作用域子目录名（`global` 或 `chat-<sha256(chatKey).slice(0,16)>`）。 */
export function resolvePromptLibraryScopeDirName(
  scope: 'global' | 'chat',
  chatKey?: string,
): string {
  const key = typeof chatKey === 'string' ? chatKey.trim() : '';
  if (scope === 'chat' && key) {
    const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
    return ACP_PROMPT_LIBRARY_CHAT_PREFIX + digest;
  }
  return ACP_PROMPT_LIBRARY_GLOBAL_SCOPE;
}

/** 计算指定作用域的工具提示词落盘目录绝对路径。 */
export function resolvePromptLibraryScopeDir(
  workspaceDir: string,
  scope: 'global' | 'chat',
  chatKey?: string,
): string {
  return path.join(
    resolvePromptLibraryDir(workspaceDir),
    resolvePromptLibraryScopeDirName(scope, chatKey),
  );
}

/** 清理 `<scopeDir>` 中多余的扁平 `.md`、`<id>/SKILL.md` 子目录与 `.tmp-` 临时文件。 */
function cleanupPromptLibraryScopeDir(
  scopeDir: string,
  keepFlatFiles: ReadonlySet<string>,
  keepSkillDirs: ReadonlySet<string>,
): number {
  if (!fs.existsSync(scopeDir)) return 0;
  let deletedCount = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(scopeDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    const fullPath = path.join(scopeDir, entry.name);
    if (entry.isFile()) {
      const isMd = entry.name.endsWith('.md');
      const isTmp = entry.name.startsWith('.tmp-');
      if (!isMd && !isTmp) continue;
      if (isMd && keepFlatFiles.has(entry.name)) continue;
      try {
        fs.rmSync(fullPath, { force: true });
        deletedCount += 1;
      } catch {
        // 单个文件清理失败不影响其余条目。
      }
      continue;
    }
    if (entry.isDirectory() && TOOL_PROMPT_SAFE_ID_RE.test(entry.name)) {
      if (keepSkillDirs.has(entry.name)) continue;
      try {
        fs.rmSync(fullPath, { recursive: true, force: true });
        deletedCount += 1;
      } catch {
        // 单个目录清理失败不影响其余条目。
      }
    }
  }
  if (keepFlatFiles.size === 0 && keepSkillDirs.size === 0) {
    try {
      fs.rmdirSync(scopeDir);
    } catch {
      // 非空或被占用时忽略。
    }
  }
  return deletedCount;
}

/**
 * 清理工作区 `.agents/skills/` 下本插件托管的 `agy-tp-*` 目录（绝不碰用户自建 skill）。
 */
export function clearWorkspaceManagedSkills(workspaceDir: string): number {
  const skillsDir = resolveManagedSkillsDir(workspaceDir);
  if (!fs.existsSync(skillsDir)) return 0;
  let deletedCount = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !MANAGED_SKILL_DIR_RE.test(entry.name)) continue;
    try {
      fs.rmSync(path.join(skillsDir, entry.name), { recursive: true, force: true });
      deletedCount += 1;
    } catch {
      // 忽略单个清理失败。
    }
  }
  try {
    fs.rmdirSync(skillsDir);
  } catch {
    // 非空（如存在用户自建 skill）时保留目录。
  }
  return deletedCount;
}

/**
 * 原子同步指定作用域的按需工具提示词文件（支持 A/B/C 三档暴露模式）。
 *
 * 契约：
 * - `'standard'`（方案 A）：`<workspaceDir>/prompt-library/<scopeDir>/<safeId>.md`；
 * - `'skill_format'`（方案 B）：`<workspaceDir>/prompt-library/<scopeDir>/<safeId>/SKILL.md`（带标准 YAML 头）；
 * - `'native_skill'`（方案 C）：`<workspaceDir>/.agents/skills/agy-tp-<safeId>/SKILL.md`（宿主原生 `<skills>` 发现）；
 * - 内容一致时跳过写盘（不抖动 mtime），变化时以 `0o600` 原子写入；
 * - 多余/已关闭/已删除/旧模式残留的文件与目录立即物理清理（`.agents/skills/` 仅管理 `agy-tp-*`）。
 */
export function syncWorkspaceToolPrompts(
  workspaceDir: string,
  scope: 'global' | 'chat',
  items: SyncWorkspaceToolPromptsItem[],
  chatKey?: string,
  options?: SyncWorkspaceToolPromptsOptions,
): SyncWorkspaceToolPromptsResult {
  const mode = resolveToolPromptMode(options?.mode);
  const readPolicy = resolveToolPromptReadPolicy(options?.readPolicy);
  const scopeDir = resolvePromptLibraryScopeDir(workspaceDir, scope, chatKey);
  const preserveExistingIds = options?.preserveExistingIds;

  const validItems: Array<{
    id: string;
    name?: string;
    description?: string;
    content: string;
  }> = [];
  const seenIds = new Set<string>();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.id !== 'string' || typeof item.content !== 'string') continue;
    const id = item.id.trim();
    if (!TOOL_PROMPT_SAFE_ID_RE.test(id)) continue;
    if (item.content.trim().length === 0) continue;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    validItems.push({
      id,
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      content: item.content,
    });
  }

  let writtenCount = 0;
  let deletedCount = 0;

  if (mode === 'native_skill') {
    // 方案 C：清理旧 prompt-library 作用域文件，并把启用条目写入 `.agents/skills/agy-tp-<id>/SKILL.md`。
    deletedCount += cleanupPromptLibraryScopeDir(scopeDir, new Set(), new Set());
    const skillsDir = resolveManagedSkillsDir(workspaceDir);

    if (validItems.length === 0) {
      deletedCount += clearWorkspaceManagedSkills(workspaceDir);
      return { scopeDir: skillsDir, writtenCount, deletedCount, activeCount: 0 };
    }

    fs.mkdirSync(skillsDir, { recursive: true });
    const desiredDirs = new Set<string>();
    for (const entry of validItems) {
      const dirName = ACP_MANAGED_SKILL_PREFIX + entry.id;
      desiredDirs.add(dirName);
      const skillDir = path.join(skillsDir, dirName);
      const filePath = path.join(skillDir, ACP_SKILL_FILE_NAME);
      if (preserveExistingIds?.has(entry.id) && fs.existsSync(filePath)) {
        continue;
      }
      const rendered = formatToolPromptSkillDocument(entry, {
        skillNamePrefix: ACP_MANAGED_SKILL_PREFIX,
        readPolicy,
      });
      let unchanged = false;
      try {
        unchanged = fs.readFileSync(filePath, 'utf8') === rendered;
      } catch {
        unchanged = false;
      }
      if (!unchanged) {
        writeFileAtomic(filePath, rendered, 0o600);
        writtenCount += 1;
      }
    }

    let existing: fs.Dirent[] = [];
    try {
      existing = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      existing = [];
    }
    for (const entry of existing) {
      if (!entry.isDirectory() || !MANAGED_SKILL_DIR_RE.test(entry.name)) continue;
      if (desiredDirs.has(entry.name)) continue;
      try {
        fs.rmSync(path.join(skillsDir, entry.name), { recursive: true, force: true });
        deletedCount += 1;
      } catch {
        // 单个清理失败不影响其余条目。
      }
    }

    return {
      scopeDir: skillsDir,
      writtenCount,
      deletedCount,
      activeCount: validItems.length,
    };
  }

  // 非 native_skill 模式：按需清理托管的 `.agents/skills/agy-tp-*`，避免切换模式后残留。
  if (options?.cleanNativeSkills === true) {
    deletedCount += clearWorkspaceManagedSkills(workspaceDir);
  }

  if (validItems.length === 0) {
    deletedCount += cleanupPromptLibraryScopeDir(scopeDir, new Set(), new Set());
    return { scopeDir, writtenCount, deletedCount, activeCount: 0 };
  }

  fs.mkdirSync(scopeDir, { recursive: true });

  if (mode === 'skill_format') {
    const keepSkillDirs = new Set<string>();
    for (const entry of validItems) {
      keepSkillDirs.add(entry.id);
      const filePath = path.join(scopeDir, entry.id, ACP_SKILL_FILE_NAME);
      if (preserveExistingIds?.has(entry.id) && fs.existsSync(filePath)) {
        continue;
      }
      const rendered = formatToolPromptSkillDocument(entry, { readPolicy });
      let unchanged = false;
      try {
        unchanged = fs.readFileSync(filePath, 'utf8') === rendered;
      } catch {
        unchanged = false;
      }
      if (!unchanged) {
        writeFileAtomic(filePath, rendered, 0o600);
        writtenCount += 1;
      }
    }
    deletedCount += cleanupPromptLibraryScopeDir(scopeDir, new Set(), keepSkillDirs);
    return {
      scopeDir,
      writtenCount,
      deletedCount,
      activeCount: validItems.length,
    };
  }

  // 默认方案 A：`<scopeDir>/<safeId>.md`
  const keepFlatFiles = new Set<string>();
  for (const entry of validItems) {
    const fileName = entry.id + '.md';
    keepFlatFiles.add(fileName);
    const filePath = path.join(scopeDir, fileName);
    if (preserveExistingIds?.has(entry.id) && fs.existsSync(filePath)) {
      continue;
    }
    let unchanged = false;
    try {
      unchanged = fs.readFileSync(filePath, 'utf8') === entry.content;
    } catch {
      unchanged = false;
    }
    if (!unchanged) {
      writeFileAtomic(filePath, entry.content, 0o600);
      writtenCount += 1;
    }
  }
  deletedCount += cleanupPromptLibraryScopeDir(scopeDir, keepFlatFiles, new Set());

  return {
    scopeDir,
    writtenCount,
    deletedCount,
    activeCount: validItems.length,
  };
}

/** 清理指定作用域的全部工具提示词文件（如对话重置回跟随全局时调用）。 */
export function clearWorkspaceToolPromptScope(
  workspaceDir: string,
  scope: 'global' | 'chat',
  chatKey?: string,
): number {
  return syncWorkspaceToolPrompts(workspaceDir, scope, [], chatKey).deletedCount;
}

/** 原子写入单条工具提示词文件（内容一致时跳过写盘，返回是否实际写入；支持 A/B/C 三档模式）。 */
export function writeWorkspaceToolPromptFile(
  workspaceDir: string,
  scope: 'global' | 'chat',
  id: string,
  content: string,
  chatKey?: string,
  options?: {
    mode?: ToolPromptExposureMode;
    readPolicy?: ToolPromptReadPolicy;
    name?: string;
    description?: string;
  },
): boolean {
  const safeId = typeof id === 'string' ? id.trim() : '';
  if (!TOOL_PROMPT_SAFE_ID_RE.test(safeId)) {
    throw new Error('tool prompt id 格式非法');
  }
  const mode = resolveToolPromptMode(options?.mode);
  const readPolicy = resolveToolPromptReadPolicy(options?.readPolicy);
  let filePath: string;
  let payload: string;
  if (mode === 'native_skill') {
    filePath = path.join(
      resolveManagedSkillsDir(workspaceDir),
      ACP_MANAGED_SKILL_PREFIX + safeId,
      ACP_SKILL_FILE_NAME,
    );
    payload = formatToolPromptSkillDocument(
      {
        id: safeId,
        ...(typeof options?.name === 'string' ? { name: options.name } : {}),
        ...(typeof options?.description === 'string' ? { description: options.description } : {}),
        content,
      },
      { skillNamePrefix: ACP_MANAGED_SKILL_PREFIX, readPolicy },
    );
  } else if (mode === 'skill_format') {
    filePath = path.join(
      resolvePromptLibraryScopeDir(workspaceDir, scope, chatKey),
      safeId,
      ACP_SKILL_FILE_NAME,
    );
    payload = formatToolPromptSkillDocument(
      {
        id: safeId,
        ...(typeof options?.name === 'string' ? { name: options.name } : {}),
        ...(typeof options?.description === 'string' ? { description: options.description } : {}),
        content,
      },
      { readPolicy },
    );
  } else {
    const scopeDir = resolvePromptLibraryScopeDir(workspaceDir, scope, chatKey);
    filePath = path.join(scopeDir, safeId + '.md');
    payload = content;
  }
  try {
    if (fs.readFileSync(filePath, 'utf8') === payload) return false;
  } catch {
    // 文件不存在或不可读：继续写入。
  }
  writeFileAtomic(filePath, payload, 0o600);
  return true;
}
