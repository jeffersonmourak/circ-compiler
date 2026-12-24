// The wire shape of one agent turn: `POST /v1/agent/turn`.
//
// The page sends the conversation so far and nothing else. The service that
// answers (a local process in the prototype, the hosted backend later) adds
// the system prompt, the tool definitions, the model and the output limit,
// calls the model once, and streams the reply back as server-sent events.
//
// The conversation is forwarded unedited: the model's own blocks, thinking
// included, must come back to it exactly as it produced them. Unedited is not
// unchecked. `validateTurnRequest` holds the request to a size and a structure
// before a byte reaches the model, and never changes it.
import { AGENT_API_VERSION, MAX_TOOL_RESULT_BYTES } from '../playground-contract.ts';

/** Tool rounds one user message may take: model calls since the reader last typed. */
export const MAX_TOOL_ROUNDS = 12;
/** Output tokens one model call may produce, thinking included. */
export const MAX_OUTPUT_TOKENS = 8192;
/** The hard limit on a conversation, and only a backstop: what ends a chat
 *  is the token count below. It is set where the token rule always fires
 *  first. The hard tier of the eval measured 2.64 bytes a conversation token
 *  on average and 3.03 in its densest chat, on top of a fixed prompt of about
 *  25,000 tokens. At 3.03 the 80,000-token line is 166,000 bytes, and the
 *  largest single call added 33,000 more; 224 KiB is above their sum. */
export const MAX_CONVERSATION_BYTES = 224 * 1024;
/** The prompt size, in tokens as the model counts them, at which a chat ends
 *  and the reader is offered a new one. It leaves room under 100,000 for the
 *  call that crosses it. */
export const PROMPT_TOKEN_LIMIT = 80_000;
/** The tokens a call's prompt held: fresh input, cache reads and cache writes together. */
export const promptTokens = (usage: TurnUsage): number => usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
export const MAX_CONVERSATION_MESSAGES = 200;
export const MAX_USER_TEXT_BYTES = 16 * 1024;
/** A tool result as the registry bounds it, plus the envelope around it. */
export const MAX_TOOL_RESULT_BLOCK_BYTES = MAX_TOOL_RESULT_BYTES + 4 * 1024;
export const MAX_TOOL_CALLS_PER_MESSAGE = 16;

export type TextBlock = { type: 'text'; text: string };
export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
/** A block the model produced. Opaque past its type: it goes back as it came. */
export type AssistantBlock = TextBlock | ToolUseBlock | { type: 'thinking' | 'redacted_thinking'; [key: string]: unknown };
export type UserMessage = { role: 'user'; content: (TextBlock | ToolResultBlock)[] };
export type AssistantMessage = { role: 'assistant'; content: AssistantBlock[] };
export type TurnMessage = UserMessage | AssistantMessage;

export interface TurnRequest {
  /** `AGENT_API_VERSION` of the page. The tool definitions the service pins
   *  are for one version; a page on another is told to reload. */
  apiVersion: number;
  messages: TurnMessage[];
  /** Ask for an answer only: the model may not call a tool in this call. The
   *  page sets it for the last call of a chat that reached its token limit.
   *  It can only take tools away, so the service has nothing to guard. */
  closing?: true;
  /** Asks for the note a new chat will start from, in place of an answer. The
   *  service adds its own instruction and switches tools off. Like `closing`
   *  it can only take tools away. The conversation may end with the model's
   *  message: the instruction is the turn that follows. */
  handover?: true;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of `outputTokens` the model spent thinking, where the API says. */
  thinkingTokens?: number;
}

/** The server-sent events of a turn, in order: any number of `text`, then one
 *  `message` or one `error`. */
export type TurnEvent =
  | { event: 'text'; data: { text: string } }
  | { event: 'message'; data: { message: AssistantMessage; stopReason: string; usage: TurnUsage; model: string; costUsd: number | null } }
  | { event: 'error'; data: TurnError };

/** Why a turn did not run or did not finish. One code per state the panel shows. */
export type TurnErrorCode =
  | 'INVALID_REQUEST'
  | 'VERSION_MISMATCH'
  | 'CONVERSATION_TOO_LONG'
  | 'TOOL_ROUND_CAP'
  | 'UNAUTHENTICATED'
  | 'DAILY_LIMIT'
  | 'MONTHLY_CEILING'
  | 'FREE_TIER_EXHAUSTED'
  | 'RATE_LIMITED'
  | 'REFUSED'
  | 'UPSTREAM_UNAVAILABLE'
  | 'STREAM_DROPPED'
  | 'INTERNAL_ERROR'
  | 'AGENT_OFF'
  | 'CONSENT_REQUIRED'
  | 'ACCOUNT_SUSPENDED';

/** `retryAfterSeconds` is how long to wait before sending again, where the
 *  service knows (a rate limit). `resetsAt` is when a limit lifts, as an ISO
 *  8601 time in UTC, where it knows that. Both are optional, and a page that
 *  does not know them ignores them.
 *
 *  `STREAM_DROPPED` is the page's own: the reply began and the connection
 *  ended before it was whole. The service never sends it; a service that
 *  cannot be reached at all is `UPSTREAM_UNAVAILABLE`.
 *
 *  `AGENT_OFF` is the service saying it is switched off for everyone: no
 *  message is taken until it is switched on again, whoever sends it.
 *
 *  `CONSENT_REQUIRED` is for an account that is signed in but agreed to an
 *  earlier privacy policy than the one in force. The page shows the policy
 *  and, once agreed, the same message can be sent.
 *
 *  `ACCOUNT_SUSPENDED` is for an account the operator suspended for abuse.
 *  No message of it is taken until the operator restores it; signing in,
 *  exporting and deleting the account still work.
 *
 *  `requestId` is a short id the service makes for each request and puts on
 *  whatever it refuses or fails. The reader can quote it when writing in;
 *  the service's log and its traces hold the same id beside the reason. A
 *  failure the page makes itself (the service was never reached, the stream
 *  dropped) has none. */
export interface TurnError { code: TurnErrorCode; message: string; retryable: boolean; retryAfterSeconds?: number; resetsAt?: string; requestId?: string }

export const TURN_ERROR_STATUS: Record<TurnErrorCode, number> = {
  INVALID_REQUEST: 400,
  VERSION_MISMATCH: 409,
  CONVERSATION_TOO_LONG: 413,
  TOOL_ROUND_CAP: 422,
  UNAUTHENTICATED: 401,
  DAILY_LIMIT: 429,
  MONTHLY_CEILING: 429,
  FREE_TIER_EXHAUSTED: 429,
  RATE_LIMITED: 429,
  REFUSED: 422,
  UPSTREAM_UNAVAILABLE: 503,
  STREAM_DROPPED: 502,
  INTERNAL_ERROR: 500,
  AGENT_OFF: 503,
  CONSENT_REQUIRED: 403,
  ACCOUNT_SUSPENDED: 403,
};

/** `closing` marks the one call a message gets after its tool rounds are
 *  spent: the service makes it with tools switched off, so the model can only
 *  tell the reader where things stand. */
export type Validation = { ok: true; request: TurnRequest; rounds: number; closing: boolean; handover: boolean } | { ok: false; error: TurnError };

const encoder = new TextEncoder();
const bytes = (value: unknown): number => encoder.encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).every((key) => allowed.includes(key));
const fail = (code: TurnErrorCode, message: string): Validation => ({ ok: false, error: { code, message, retryable: false } });
const invalid = (message: string): Validation => fail('INVALID_REQUEST', message);

const ASSISTANT_TYPES = new Set(['text', 'tool_use', 'thinking', 'redacted_thinking']);

/**
 * Check a request body. `tools` is the set of tool names the service pins;
 * a call to anything else was not made by the model it serves.
 *
 * What is checked: the version; that nothing but the conversation is sent (a
 * client cannot supply a system prompt, tools, a model or a limit); sizes;
 * that turns alternate and begin and end with the user; the type and fields of
 * every block the page writes, and the type of every block the model wrote;
 * that every tool call has exactly one result, in the next message, ahead of
 * any text; and the tool rounds taken since the reader last typed.
 */
export function validateTurnRequest(body: unknown, tools: ReadonlySet<string>, rawBytes?: number): Validation {
  if (!isRecord(body)) return invalid('The request body must be a JSON object.');
  if (body.apiVersion !== AGENT_API_VERSION) return fail('VERSION_MISMATCH', `This service speaks agent API version ${AGENT_API_VERSION}. Reload the page.`);
  if (!onlyKeys(body, ['apiVersion', 'messages', 'closing', 'handover'])) return invalid('Only apiVersion, messages, closing and handover are accepted. The system prompt, tools, model and limits are set by the service.');
  if (body.closing !== undefined && body.closing !== true) return invalid('closing, when sent, must be true.');
  if (body.handover !== undefined && body.handover !== true) return invalid('handover, when sent, must be true.');
  const handover = body.handover === true;
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return invalid('messages must be a nonempty array.');
  if (messages.length > MAX_CONVERSATION_MESSAGES) return fail('CONVERSATION_TOO_LONG', `A conversation may hold at most ${MAX_CONVERSATION_MESSAGES} messages. Continue in a new chat.`);
  if ((rawBytes ?? bytes(body)) > MAX_CONVERSATION_BYTES) return fail('CONVERSATION_TOO_LONG', `A conversation may be at most ${MAX_CONVERSATION_BYTES} bytes. Continue in a new chat.`);

  /** Tool calls of the previous assistant message still owed a result. */
  let owed: string[] = [];
  let rounds = 0;
  const seenIds = new Set<string>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const at = `messages[${index}]`;
    if (!isRecord(message) || !onlyKeys(message, ['role', 'content'])) return invalid(`${at} must be an object with role and content.`);
    const expected = index % 2 === 0 ? 'user' : 'assistant';
    if (message.role !== expected) return invalid(`${at} must have role ${expected}: turns alternate, starting with the user.`);
    if (!Array.isArray(message.content) || message.content.length === 0) return invalid(`${at}.content must be a nonempty array of blocks.`);

    if (message.role === 'user') {
      const results: string[] = [];
      let textSeen = false;
      for (const block of message.content) {
        if (!isRecord(block)) return invalid(`${at} holds a block that is not an object.`);
        if (block.type === 'tool_result') {
          if (textSeen) return invalid(`${at}: tool results must come before any text.`);
          if (!onlyKeys(block, ['type', 'tool_use_id', 'content', 'is_error']) || typeof block.tool_use_id !== 'string' || typeof block.content !== 'string' || (block.is_error !== undefined && typeof block.is_error !== 'boolean')) return invalid(`${at} holds a malformed tool_result.`);
          if (bytes(block.content) > MAX_TOOL_RESULT_BLOCK_BYTES) return invalid(`${at} holds a tool result over ${MAX_TOOL_RESULT_BLOCK_BYTES} bytes.`);
          results.push(block.tool_use_id);
        } else if (block.type === 'text') {
          if (!onlyKeys(block, ['type', 'text']) || typeof block.text !== 'string' || block.text.length === 0) return invalid(`${at} holds a malformed text block.`);
          if (bytes(block.text) > MAX_USER_TEXT_BYTES) return invalid(`${at} holds a message over ${MAX_USER_TEXT_BYTES} bytes.`);
          textSeen = true;
        } else return invalid(`${at} holds a block of a type the page may not send.`);
      }
      if (results.length !== owed.length || new Set(results).size !== results.length || results.some((id) => !owed.includes(id))) return invalid(`${at} must answer each tool call of the message before it exactly once.`);
      // Text is the reader typing, which starts a new count. It can arrive
      // with tool results: a turn the reader stopped still owes them. The
      // loop itself never sends text with results; what it has to tell the
      // model goes inside a result.
      if (textSeen) rounds = 0;
      owed = [];
    } else {
      rounds += 1;
      for (const block of message.content) {
        if (!isRecord(block) || typeof block.type !== 'string' || !ASSISTANT_TYPES.has(block.type)) return invalid(`${at} holds a block of a type the model does not produce here.`);
        if (block.type === 'tool_use') {
          if (typeof block.id !== 'string' || block.id.length === 0 || typeof block.name !== 'string' || !isRecord(block.input)) return invalid(`${at} holds a malformed tool_use.`);
          if (!tools.has(block.name)) return invalid(`${at} calls a tool that is not a tool of this service.`);
          if (seenIds.has(block.id)) return invalid(`${at} reuses a tool call id.`);
          seenIds.add(block.id);
          owed.push(block.id);
        } else if (block.type === 'text' && typeof block.text !== 'string') return invalid(`${at} holds a malformed text block.`);
      }
      if (owed.length > MAX_TOOL_CALLS_PER_MESSAGE) return invalid(`${at} makes more than ${MAX_TOOL_CALLS_PER_MESSAGE} tool calls.`);
    }
  }
  // A hand-over call may follow the model's own last message, as long as that
  // message asked for no tool: the service's instruction is the next turn.
  if (messages.length % 2 === 0 && !(handover && owed.length === 0)) return invalid(handover ? 'A hand-over may not follow tool calls that have no results.' : 'The conversation must end with a user message.');
  // After the last tool round one more call is allowed, without tools. A
  // hand-over is made without tools whatever the count, so it is not held to it.
  if (rounds > MAX_TOOL_ROUNDS && !handover) return fail('TOOL_ROUND_CAP', `This message has used its ${MAX_TOOL_ROUNDS} tool rounds and its closing reply.`);
  return { ok: true, request: body as unknown as TurnRequest, rounds, closing: handover || rounds === MAX_TOOL_ROUNDS || body.closing === true, handover };
}

/** One server-sent event, framed. */
export function encodeTurnEvent(event: TurnEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

/** The events in a chunk of stream text, and the incomplete tail to carry over. */
export function decodeTurnEvents(buffer: string): { events: TurnEvent[]; rest: string } {
  const events: TurnEvent[] = [];
  const frames = buffer.split('\n\n');
  const rest = frames.pop() ?? '';
  for (const frame of frames) {
    let name = '';
    let data = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('event: ')) name = line.slice(7);
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    if (name !== 'text' && name !== 'message' && name !== 'error') continue;
    try { events.push({ event: name, data: JSON.parse(data) } as TurnEvent); } catch { /* a frame that is not JSON is not an event */ }
  }
  return { events, rest };
}
