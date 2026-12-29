// What the panel says when a turn is blocked, drops, or is stopped: one
// state per error code, in the words of the design boards. Text only, so it
// can be read and tested without a page.
import { MAX_TOOL_ROUNDS, type TurnError, type TurnErrorCode } from './turn-protocol.ts';

/** What Retry does after a reply that broke off. */
export const RETRY_SAME = 'Retry carries on with the same message.';

/** What stands in the project when a turn ends short. */
export interface Standing {
  /** The agent changed the project and the reader has not kept or reverted it. */
  changed: boolean;
  /** The last build check of this message, if one ran. */
  check: { built: boolean; errors: number } | null;
  /** Changes applied since the last build check. */
  unchecked: number;
}

export interface PanelState {
  /** Keys the state for styling and for the page checks. */
  key: string;
  title: string;
  lines: string[];
  /** The one thing offered inside the card, if any. `reload` loads the page again. */
  action?: 'retry' | 'continue' | 'reload';
  /** Also offer a way to report the fault. */
  report?: true;
}

/** Where a fault in the playground is reported: the repository's form for it, filled with the error's code and the request id and nothing else. Nothing the reader wrote goes into the address. */
export function reportUrl(code: string, requestId: string | null): string {
  const query = new URLSearchParams({ template: 'agent-problem.yml', 'error-code': code });
  if (requestId) query.set('request-id', requestId);
  return `https://github.com/jeffersonmourak/circ-compiler/issues/new?${query}`;
}

/** The words of the request id that a refused call carries: something to quote when writing in. */
export const REQUEST_ID_TEXT = { label: 'Request id', copy: 'Copy', copied: 'Copied', quote: 'Quote the request id when you write in.' };

/** The id the service put on what it refused or failed. An error the page made itself has none, and one that is not short plain text is not shown. */
export function requestIdOf(error: TurnError): string | null {
  const id: unknown = error.requestId;
  return typeof id === 'string' && /^[\w.:-]{1,64}$/.test(id) ? id : null;
}

/** What a suspended account is told: in the card when a message is refused, and on its Account page. */
export const SUSPENDED_TEXT = {
  title: 'This account is suspended.',
  what: 'The agent takes no messages from it. The Terms say what leads to this.',
  still: 'You can still export your data or delete the account, under Account. Everything else in the playground still works.',
  appeal: 'If you think this is a mistake, write to the address in the Privacy policy.',
  placeholder: 'This account is suspended.',
  foot: 'suspended',
  kept: 'That this account is suspended, for 12 months, under a keyed hash with no email, name or id. A new account made with the same sign-in or address in that time is suspended too.',
};

/** The codes that stop a message before the model has seen it, for a reason
 *  that sending again at once will not cure. */
const BLOCKS: ReadonlySet<TurnErrorCode> = new Set(['DAILY_LIMIT', 'MONTHLY_CEILING', 'FREE_TIER_EXHAUSTED', 'RATE_LIMITED', 'UNAUTHENTICATED', 'AGENT_OFF', 'CONSENT_REQUIRED', 'ACCOUNT_SUSPENDED']);
export const isBlock = (code: TurnErrorCode): boolean => BLOCKS.has(code);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** "5 h 12 min", "12 min", "less than a minute". */
export function describeWait(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'less than a minute';
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return plural(Math.floor(hours / 24), 'day');
  return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

/** "Jan 13": the day a monthly limit lifts, in UTC, as the service counts it. The service says which day; the page assumes none. */
export function describeDay(time: number): string {
  return new Date(time).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** When a limit lifts, if the service said and it is a time. */
export function resetTime(error: TurnError): number | null {
  const time = typeof error.resetsAt === 'string' ? Date.parse(error.resetsAt) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

/** How long to wait before sending again, if the service said: whole seconds, at most an hour. */
export function retryWait(error: TurnError): number | null {
  const seconds = error.retryAfterSeconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? Math.min(3600, Math.ceil(seconds)) : null;
}

/** What is applied, for a turn that ended before its answer. Null when nothing is. */
export function describeStanding(standing: Standing): string | null {
  if (!standing.changed) return null;
  if (standing.check && standing.unchecked === 0) return standing.check.built ? 'The change so far is applied and builds.' : `The change so far is applied and still has ${plural(standing.check.errors, 'error')}.`;
  return 'The change made so far is applied.';
}

/**
 * The state for a turn that ended in an error. `kept` says the message never
 * reached the model and is back in the composer; without it the reply had
 * begun, and the state says so instead of claiming nothing was sent.
 *
 * `first` says that no call of this message has ever been answered: not
 * before this error, and not before an earlier Retry. Only then does the
 * service give the message back, and only then does a card say it was not
 * counted. `output` says the call that failed had begun to answer.
 */
export function describeError(error: TurnError, how: { kept: boolean; standing: Standing; now: number; first?: boolean; output?: boolean }): PanelState {
  const { kept, standing, now } = how;
  const first = how.first === true;
  const applied = describeStanding(standing);
  const reset = resetTime(error);
  const partWay = ['The reply stopped part-way.', describeStanding(standing)].filter((line): line is string => line !== null).join(' ');
  const notSent = kept ? 'Your message was not sent. It is kept below.' : partWay;
  switch (error.code) {
    case 'DAILY_LIMIT':
      return { key: error.code, title: 'Daily limit reached.', lines: [notSent, `${reset !== null && reset > now ? `Resets in ${describeWait(reset - now)}. ` : ''}Everything else in the playground still works.`] };
    case 'MONTHLY_CEILING':
      return { key: error.code, title: 'Monthly allowance used up.', lines: [notSent, `The free plan has a monthly ceiling as well as the daily count.${reset !== null ? ` It resets on ${describeDay(reset)}.` : ''}`] };
    case 'FREE_TIER_EXHAUSTED':
      return { key: error.code, title: 'The free agent is used up for this month.', lines: [`This is the shared budget, not your account.${reset !== null ? ` It returns on ${describeDay(reset)}.` : ''}`, `${kept ? 'Your message is kept below.' : partWay} Everything else in the playground still works.`] };
    case 'RATE_LIMITED':
      return { key: error.code, title: 'Slow down a little.', lines: [`Too many requests in a short time. ${kept ? 'Your message is kept below.' : partWay}`], ...(kept ? {} : { action: 'retry' as const }) };
    case 'UNAUTHENTICATED':
      return { key: error.code, title: 'Sign in again to continue', lines: [`Your session ended. ${kept ? 'This chat and your message are kept in this tab.' : 'This chat is kept in this tab.'}`] };
    case 'AGENT_OFF':
      return { key: error.code, title: 'The agent is switched off for now.', lines: ['It is off for everyone, not only for you.', `${kept ? 'Your message is kept below.' : partWay} Everything else in the playground still works.`] };
    case 'CONSENT_REQUIRED':
      return { key: error.code, title: 'The privacy policy changed.', lines: ['Agree to the new one to go on.', kept ? 'Your message is kept below.' : partWay] };
    case 'ACCOUNT_SUSPENDED':
      return { key: error.code, title: SUSPENDED_TEXT.title, lines: [SUSPENDED_TEXT.what, SUSPENDED_TEXT.still, `${kept ? 'Your message is kept below.' : partWay} ${SUSPENDED_TEXT.appeal}`] };
    case 'STREAM_DROPPED':
      return { key: error.code, title: 'The connection dropped.', lines: [partWay, first ? 'Sending again will not count twice.' : RETRY_SAME], action: 'retry' };
    case 'VERSION_MISMATCH':
      return { key: error.code, title: 'The playground was updated.', lines: ['This tab runs an older version, so the agent cannot take the message.', `${applied ? `${applied} ` : ''}Reload to get the new version. Your projects stay in this browser.`], action: 'reload' };
    case 'UPSTREAM_UNAVAILABLE':
      // The service saying the model is down, or the page failing to reach the service: the page cannot tell which.
      return { key: error.code, title: 'The agent could not be reached.', lines: first ? ['This message was not counted.'] : [partWay, RETRY_SAME], action: 'retry' };
    case 'REFUSED':
      if (first && how.output !== true) return { key: error.code, title: 'The model declined this request.', lines: ['It was not counted.', 'Rephrase it, or ask for something else.'] };
      // Steps taken before the refusal stay applied, and the card under the transcript offers to keep or revert them.
      return { key: error.code, title: 'The model declined to go on.', lines: applied ? [`${applied} Keep it or revert it below.`, 'Rephrase the request, or ask for something else.'] : ['Rephrase the request, or ask for something else.'] };
    case 'INVALID_REQUEST':
      return { key: error.code, title: 'The agent could not read this message.', lines: ['The request was not accepted. This is a fault in the playground, not in what you wrote.', `${applied ? `${applied} ` : ''}Reload and try again.`], action: 'reload', report: true };
    default:
      return { key: error.code, title: error.message || 'The agent service failed.', lines: [], ...(error.retryable ? { action: 'retry' as const } : {}) };
  }
}

/** The message used all its tool rounds. The model's closing answer stands above this. */
export function describeRoundCap(standing: Standing): PanelState {
  return { key: 'round_cap', title: `Stopped at ${MAX_TOOL_ROUNDS} tool rounds.`, lines: [describeStanding(standing)].filter((line): line is string => line !== null), action: 'continue' };
}

/** The reader pressed Stop. */
export function describeStopped(standing: Standing): PanelState {
  const line = !standing.changed ? null
    : standing.unchecked > 0 ? `${standing.unchecked === 1 ? 'One change was' : `${standing.unchecked} changes were`} applied before the stop and ${standing.unchecked === 1 ? 'has' : 'have'} not been compiled.`
    : 'The change made before the stop is applied.';
  return { key: 'stopped', title: 'Stopped.', lines: line ? [line] : [] };
}

/** While the first call of a message has produced nothing yet. */
export const COLD_START = { title: 'Waking the agent…', line: 'a few seconds', afterMs: 2000 };

/** What the Send button reads while a rate limit runs down. */
export const sendAgainIn = (seconds: number): string => (seconds > 0 ? `Send again in ${seconds} s` : 'Send again');
