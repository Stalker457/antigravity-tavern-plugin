/**
 * ACP 纯文本叙事工作区（层 1：工作区 PreToolUse 硬拦截）。
 *
 * 为什么需要独立工作区：
 * `agy acp` 启动后以 `cwd` 作为项目根，会自动加载 `<cwd>/.agents/hooks.json`；
 * 把叙事护栏挂在工作区内可以做到「物理隔离」——插件自身目录与真实用户项目目录
 * 都不会被写入任何文件。
 *
 * 依赖纯度：仅 `node:fs` / `node:path`，生成的 `deny-tools.mjs` 同样零第三方依赖。
 */
import fs from 'node:fs';
import path from 'node:path';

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
export const ACP_DENY_TOOLS_SCRIPT_SOURCE = [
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

/** 工作区 `.agents/hooks.json` 的结构。 */
export interface AcpNarrativeHooksConfig {
  [hookName: string]: {
    enabled: boolean;
    PreToolUse: AcpNarrativeHookGroup[];
  };
}

/**
 * 构造工作区 hooks 配置。
 *
 * 关键点：命令必须用 `JSON.stringify(scriptPath)` 包住绝对路径，
 * 否则 Windows 上含空格或反斜杠的路径会被宿主 shell 拆坏。
 */
export function buildAcpNarrativeHooksConfig(
  denyScriptPath: string,
): AcpNarrativeHooksConfig {
  const scriptPath = path.resolve(String(denyScriptPath ?? ''));
  return {
    [ACP_NARRATIVE_HOOK_NAME]: {
      enabled: true,
      PreToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: 'node ' + JSON.stringify(scriptPath),
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
}

/** 内容一致时跳过写入，保证幂等且不抖动 mtime。 */
function writeFileIfChanged(filePath: string, content: string): void {
  try {
    if (fs.readFileSync(filePath, 'utf8') === content) return;
  } catch {
    // 文件不存在或不可读：继续写入。
  }
  fs.writeFileSync(filePath, content, 'utf8');
}

/**
 * 幂等创建 ACP 叙事工作区。
 *
 * 产物：`<baseDir>/acp-workspace/.agents/{deny-tools.mjs, hooks.json}`。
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

  const denyScriptPath = path.join(agentsDir, ACP_DENY_TOOLS_SCRIPT_NAME);
  const hooksPath = path.join(agentsDir, ACP_HOOKS_FILE_NAME);
  writeFileIfChanged(denyScriptPath, ACP_DENY_TOOLS_SCRIPT_SOURCE);
  writeFileIfChanged(
    hooksPath,
    JSON.stringify(buildAcpNarrativeHooksConfig(denyScriptPath), null, 2) + '\n',
  );
  return workspaceDir;
}
