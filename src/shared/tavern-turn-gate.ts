export const ACP_TURN_TICKET_HEADER_NAME = 'X-Agy-Turn-Ticket';
export const MAX_ACP_CHAT_KEY_LENGTH = 256;
export type MainTurnType = 'normal' | 'regenerate' | 'swipe' | 'continue' | 'impersonate';
export const ALLOWED_MAIN_TURN_TYPES: ReadonlySet<string> = new Set([
  '', 'normal', 'regenerate', 'swipe', 'continue', 'impersonate',
]);

export function normalizeMainTurnType(raw: unknown): string {
  return raw == null ? '' : typeof raw === 'string' ? raw.trim().toLowerCase() : '\u0000';
}

type Fields = Record<string, unknown>;
function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function matchesExpectedModel(actual: unknown, expected?: string | readonly string[]): boolean {
  if (expected === undefined || expected === '') return true;
  if (typeof expected === 'string') return actual === expected;
  return typeof actual === 'string' && expected.includes(actual);
}

export function isAllowedMainTurnPayload(data: unknown, isValidEndpoint: (url: unknown) => boolean,
  options: { requireOpenAiCompatFormat?: boolean; expectedModel?: string | readonly string[]; expectedSecretId?: string | null } = {}
): boolean {
  if (!record(data) || data.chat_completion_source !== 'custom' ||
      (options.requireOpenAiCompatFormat && data.custom_api_format !== 'openai_compat') ||
      !matchesExpectedModel(data.model, options.expectedModel) ||
      isValidEndpoint(data.custom_url) !== true || !ALLOWED_MAIN_TURN_TYPES.has(normalizeMainTurnType(data.type)) ||
      data.dryRun === true || data.quiet === true) return false;
  for (const list of [data.tools, data.functions]) {
    if (list != null && (!Array.isArray(list) || list.length)) return false;
  }
  const secret = data.secret_id;
  return options.expectedSecretId === undefined || secret == null || secret === '' ||
    (typeof secret === 'string' && secret === options.expectedSecretId);
}

export function mergeCustomIncludeHeadersYaml(existing: unknown, headerName: string, headerValue: string): string {
  const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').trim();
  const name = clean(headerName);
  const value = clean(headerValue);
  if (!name || name.includes(':')) throw new TypeError('Invalid header name');
  const matches = (key: string) => key.toLowerCase() === name.toLowerCase();
  const raw = typeof existing === 'string' ? existing.trim() : '';
  if (raw.startsWith('{')) {
    try {
      const obj: unknown = JSON.parse(raw);
      if (record(obj)) {
        for (const key of Object.keys(obj)) if (matches(key)) delete obj[key];
        return JSON.stringify({ ...obj, [name]: value });
      }
    } catch { /* Fall through to line-oriented YAML. */ }
  }
  const lines = raw.split(/\r\n?|\n/).filter(line => {
    const colon = line.indexOf(':');
    return colon < 0 || !matches(line.slice(0, colon).trim().replace(/^(['"])(.*)\1$/, '$2'));
  });
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return [...lines, name + ': ' + value].join('\n');
}

const part = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
export function buildAcpChatKey(characterName: unknown, chatId: unknown): string {
  const name = part(characterName), id = part(chatId);
  const key = name && id && name + '::' + id;
  return key.length <= MAX_ACP_CHAT_KEY_LENGTH ? key : '';
}

export interface ChatIdentity { kind: 'character' | 'group'; ownerId: string; chatId: string }
export function readChatIdentityFromContext(ctx: unknown): { chatKey: string; chatIdentity: ChatIdentity } | null {
  if (!record(ctx)) return null;
  const group = part(ctx.groupId);
  const id = part(ctx.characterId);
  const groups = Array.isArray(ctx.groups) ? ctx.groups : [];
  const g = groups.find(item => record(item) && part(item.id) === group);
  const c = (Array.isArray(ctx.characters) || record(ctx.characters)) && id
    ? (ctx.characters as Fields)[id] : undefined;
  const character = record(c) ? c : {};
  const name = group ? part(g?.name) || group : part(character.name) || part(ctx.name2);
  const ownerId = group || part(character.avatar) || part(character.name) || id || name;
  const chatId = (part(ctx.chatId) || part(group ? g?.chat_id : character.chat)).replace(/\.jsonl$/i, '').trim();
  const chatKey = buildAcpChatKey(name, chatId);
  return chatKey && ownerId ? { chatKey, chatIdentity: { kind: group ? 'group' : 'character', ownerId, chatId } } : null;
}

export interface GestureSnapshot {
  isTrusted: boolean;
  eventType: string;
  targetId?: string;
  targetMatches?: (selector: string) => boolean;
  key?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  inputText?: string;
  continueOnSend?: boolean;
  canSwipeCreateNewMessage?: boolean;
}

export function classifyHumanGestureEvent(e: GestureSnapshot): MainTurnType | null {
  if (e.isTrusted !== true) return null;
  const matches = (id: string) => e.targetId === id || e.targetMatches?.('#' + id);
  if (e.eventType === 'keydown') {
    if (!matches('send_textarea') || e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey ||
        e.metaKey || e.isComposing || e.repeat) return null;
  } else if (e.eventType === 'click') {
    if (matches('mes_impersonate')) return 'impersonate';
    if (matches('mes_continue') || matches('option_continue')) return 'continue';
    if (matches('option_regenerate')) return 'regenerate';
    if (e.targetMatches?.('.swipe_right')) return e.canSwipeCreateNewMessage === true ? 'swipe' : null;
    if (!matches('send_but')) return null;
  } else return null;
  const text = e.inputText?.trim();
  if (text?.startsWith('/')) return null;
  return text ? 'normal' : e.continueOnSend === true ? 'continue' : null;
}
