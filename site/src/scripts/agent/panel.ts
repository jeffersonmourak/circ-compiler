// The chat panel of the embedded agent prototype, at the smallest size that
// lets the agent be judged: a transcript, a composer with Send and Stop, the
// checkpoint with Keep and Revert, and the two questions the agent must ask.
//
// It is built in script and carries its own styles, so nothing of it is in
// the page markup or the site stylesheet, and no production build holds it.
// It reads the playground's own tokens and button classes, so it follows the
// theme. Its look follows the design boards for the agent panel; its icons
// are CSS masks, so the transcript stays text and is stored as before.
import { describeLeft, isLow, mountAccount, type AccountView } from './account.ts';
import { drawMarkdown, parseMarkdown } from './markdown.ts';
import type { ChangeList, CheckpointDetails, CheckpointSummary, FileChange } from './checkpoint.ts';
import type { Confirmation } from './confirm.ts';
import type { TranscriptNode } from './chat-store.ts';
import type { DevAgent, HandoverEvent, PanelView } from './dev-entry.ts';
import { COMPILE_AFTER, type EndReason, type LoopEvent } from './loop.ts';
import { describeCheck, describeWork } from './steps.ts';
import { COLD_START, REQUEST_ID_TEXT, RETRY_SAME, describeError, describeRoundCap, describeStopped, isBlock, reportUrl, requestIdOf, retryWait, sendAgainIn, type PanelState, type Standing } from './states.ts';

const STYLE = `
.pg-chat { --chat-ink2: color-mix(in srgb, var(--fg) 80%, var(--bg)); --chat-line: color-mix(in srgb, var(--fg) 34%, var(--bg)); --chat-warn: #8e4a0e;
  display: flex; flex-direction: column; gap: 10px; height: 100%; box-sizing: border-box; min-height: 360px; font: 13px/1.5 var(--font-mono); color: var(--fg); }
[data-theme='dark'] .pg-chat { --chat-warn: #e0a45c; }
.pg-chat [hidden] { display: none !important; }
.pg-chat-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.pg-chat :is(.pg-chat-send, .pg-chat-stop, .pg-chat-kept, .pg-chat-step, .pg-chat-state, .pg-chat-wait, [data-action='keep'], [data-action='continue'], .pg-chat-retry, .pg-chat-starter)::before { content: ''; flex: none; background: currentColor; -webkit-mask: var(--chat-icon) center / contain no-repeat; mask: var(--chat-icon) center / contain no-repeat; }

/* the head: what this is. New chat sits in the panel's own header, beside Close. */
.pg-chat-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex: none; margin: -4px 0 0; border-bottom: 1px solid var(--border); }
.pg-chat-head .pg-side-title { margin: 0 0 -1px; padding: 0 2px 7px; border-bottom: 2px solid var(--accent); color: var(--accent); font: 600 12.5px/1.4 var(--font-mono); letter-spacing: 0; text-transform: none; }
.pg-chat-head span { margin-left: auto; color: var(--chat-ink2); font-size: 11.5px; }
.pg-chat-tab { margin: 0 0 -1px; padding: 0 2px 7px; border: 0; border-bottom: 2px solid transparent; border-radius: 0; background: none; color: var(--chat-ink2); font: 12.5px/1.4 var(--font-mono); cursor: pointer; }
.pg-chat-head .pg-side-title .pg-chat-tab { margin: 0; padding: 0; border: 0; color: inherit; font: inherit; }
.pg-chat-tab:hover { color: var(--fg); }
.pg-chat-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.pg-chat[data-view='account'] .pg-chat-head .pg-side-title { border-bottom-color: transparent; color: var(--chat-ink2); font-weight: 400; }
.pg-chat[data-view='account'] .pg-chat-tab[data-tab='account'] { border-bottom-color: var(--accent); color: var(--accent); font-weight: 600; }
.pg-chat[data-view='account'] > :not(style, .pg-chat-head, .pg-chat-account) { display: none !important; }
.pg-chat:not([data-view='account']) > .pg-chat-account { display: none; }

/* sign-in, the terms and the account: the reader's standing with the service, never part of a chat */
.pg-chat-gate { display: flex; flex-direction: column; gap: 12px; flex: none; }
.pg-chat .pg-chat-gate p { margin: 0; color: var(--chat-ink2); font-size: 12px; }
.pg-chat-gate h4 { margin: 0; font: 400 24px/1.2 var(--font-prose); letter-spacing: 0; color: var(--fg); }
.pg-chat:is([data-auth='signed_out'], [data-auth='consent'], [data-auth='checking']) .pg-chat-empty { flex: none; }
.pg-chat:is([data-auth='signed_out'], [data-auth='checking']) .pg-chat-starters, .pg-chat[data-auth='consent'] .pg-chat-empty > * { display: none; }
.pg-chat:is([data-auth='signed_out'], [data-auth='consent'], [data-auth='checking']) .pg-chat-log:empty { display: none; }
.pg-chat:is([data-auth='signed_out'], [data-auth='consent'], [data-auth='checking']) .pg-chat-gate { flex: 1 1 0; min-height: 0; overflow-y: auto; }
.pg-chat-signin strong { font-size: 13px; }
.pg-chat-providers { display: flex; flex-direction: column; gap: 8px; }
.pg-chat-provider { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'/%3E%3Cpath d='M4 20c1.6-3.4 4.4-5 8-5s6.4 1.6 8 5'/%3E%3C/svg%3E"); display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 38px; }
.pg-chat-provider::before, .pg-chat-avatar::before { content: ''; flex: none; width: 15px; height: 15px; background: currentColor; -webkit-mask: var(--chat-icon) center / contain no-repeat; mask: var(--chat-icon) center / contain no-repeat; }
.pg-chat-provider:disabled { opacity: 0.6; cursor: progress; }
.pg-chat-provider[data-busy]::before { -webkit-mask: none; mask: none; background: none; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; box-sizing: border-box; animation: pg-chat-turn 0.8s linear infinite; }
@keyframes pg-chat-turn { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .pg-chat-provider[data-busy]::before { animation: none; } }
/* a line that says what just happened: done, a warning, or something that failed */
.pg-chat .pg-chat-line { --line-tone: var(--chat-warn); --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 4l9 16H3z'/%3E%3Cpath d='M12 10v4'/%3E%3Cpath d='M12 17v.5'/%3E%3C/svg%3E"); display: flex; gap: 8px; margin: 0; padding: 8px 10px; border-radius: 6px; background: color-mix(in srgb, var(--line-tone) 10%, transparent); color: var(--fg); font-size: 12px; line-height: 1.45; }
.pg-chat-line::before { content: ''; flex: none; width: 15px; height: 15px; margin-top: 1px; background: var(--line-tone); -webkit-mask: var(--chat-icon) center / contain no-repeat; mask: var(--chat-icon) center / contain no-repeat; }
.pg-chat .pg-chat-line[data-tone='danger'] { --line-tone: var(--danger); }
.pg-chat .pg-chat-line[data-tone='ok'] { --line-tone: var(--term-ok); --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5 9-10'/%3E%3C/svg%3E"); }
.pg-chat .pg-chat-gate .pg-chat-checking { display: flex; align-items: center; gap: 9px; color: var(--fg); font-size: 13px; }
.pg-chat-checking::before { content: ''; flex: none; box-sizing: border-box; width: 12px; height: 12px; border: 2px solid var(--accent); border-right-color: transparent; border-radius: 50%; animation: pg-chat-turn 0.8s linear infinite; }
.pg-chat-about { display: flex; flex-direction: column; gap: 6px; }
.pg-chat-link { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; text-decoration: underline; cursor: pointer; }
.pg-chat-told { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border: 1px solid var(--chat-line); border-radius: 8px; background: var(--bg); }
.pg-chat-told strong { font-weight: 600; font-size: 12px; }
.pg-chat-told p + strong { margin-top: 6px; }
.pg-chat-check { display: grid; grid-template-columns: 18px 1fr; column-gap: 10px; align-items: start; cursor: pointer; }
.pg-chat-check input { width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--accent); }
.pg-chat-check small { display: block; color: var(--chat-ink2); font-size: 11.5px; }
.pg-chat-account { display: flex; flex-direction: column; gap: 14px; flex: 1 1 0; min-height: 0; overflow-y: auto; }
.pg-chat .pg-chat-account p { margin: 0; color: var(--chat-ink2); font-size: 12px; }
.pg-chat-section { display: flex; flex-direction: column; gap: 8px; padding-bottom: 14px; border-bottom: 1px solid var(--border); }
.pg-chat-section .pg-side-title { margin: 0; }
.pg-chat-who { display: flex; align-items: center; gap: 8px; }
.pg-chat-who strong { flex: 1; min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
.pg-chat-avatar { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 26px; height: 26px; border: 1px solid var(--chat-line); border-radius: 50%; color: var(--accent); --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'/%3E%3Cpath d='M4 20c1.6-3.4 4.4-5 8-5s6.4 1.6 8 5'/%3E%3C/svg%3E"); }
.pg-chat-facts { display: grid; grid-template-columns: 76px 1fr; gap: 6px 8px; margin: 0; font-size: 12px; }
.pg-chat-facts dt { color: var(--chat-ink2); }
.pg-chat-facts dd { margin: 0; overflow-wrap: anywhere; }
.pg-chat .pg-chat-account .pg-chat-standin { font-size: 11.5px; }
.pg-chat-section:last-of-type { border-bottom: 0; }
.pg-chat-meter { display: block; height: 6px; margin-top: 5px; border-radius: 3px; background: var(--pane-label-bg); overflow: hidden; }
.pg-chat-meter::before { content: ''; display: block; width: var(--used, 0%); height: 100%; background: var(--accent); }
.pg-chat-facts dd[data-low] .pg-chat-meter::before { background: var(--chat-warn); }
.pg-chat-legal a { color: var(--accent); text-underline-offset: 3px; }
.pg-chat .pg-chat-account [data-action='delete'] { border-color: var(--danger); color: var(--danger); }
.pg-chat .pg-chat-account [data-action='confirm-delete'] { background: var(--danger); border-color: var(--danger); color: var(--bg); }
.pg-chat .pg-chat-account .pg-chat-notice { padding: 10px 12px; border: 1px solid var(--danger); border-radius: 8px; background: var(--bg); color: var(--fg); }
.pg-chat-notice strong { font-weight: 600; }
.pg-chat-notice span { display: block; margin-top: 6px; color: var(--chat-ink2); }
/* the question that deleting asks: the whole tab, its two answers held at the bottom */
.pg-chat-account[data-confirm] .pg-chat-section { flex: none; gap: 10px; padding-bottom: 0; }
.pg-chat-account .pg-chat-confirm-title { margin: 0; font: 400 22px/1.2 var(--font-prose); letter-spacing: 0; text-transform: none; color: var(--fg); }
.pg-chat-account [data-confirm] > strong { font-weight: 600; font-size: 12.5px; }
.pg-chat .pg-chat-account [data-confirm] ul { display: flex; flex-direction: column; gap: 5px; margin: 0; padding-left: 2.2ch; }
.pg-chat .pg-chat-account [data-confirm] li { margin: 0; font-size: 12px; line-height: 1.5; color: var(--fg); }
.pg-chat-confirm-foot { position: sticky; bottom: 0; display: flex; flex-direction: column; gap: 8px; margin-top: 4px; padding: 10px 0 2px; border-top: 1px solid var(--danger); background: var(--pane-bg); }
.pg-chat .pg-chat-account .pg-chat-confirm-foot .pg-chat-line { color: var(--fg); font-weight: 600; }
.pg-chat-new { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 5v14'/%3E%3Cpath d='M5 12h14'/%3E%3C/svg%3E"); display: inline-flex; align-items: center; justify-content: center; flex: none; width: 28px; height: 28px; margin-left: auto; padding: 0; border: 0; border-radius: 6px; background: transparent; color: color-mix(in srgb, var(--fg) 80%, var(--bg)); cursor: pointer; }
.pg-chat-new::before { content: ''; width: 17px; height: 17px; background: currentColor; -webkit-mask: var(--chat-icon) center / contain no-repeat; mask: var(--chat-icon) center / contain no-repeat; }
.pg-chat-new:hover:not(:disabled) { background: var(--pane-label-bg); color: var(--fg); }
.pg-chat-new:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.pg-chat-new:disabled { opacity: 0.45; cursor: not-allowed; }
.pg-chat-new .pg-chat-sr, .pg-chat-kept .pg-chat-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* the transcript: newest at the bottom, the composer under it */
.pg-chat-log { display: flex; flex-direction: column; flex: 1 1 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding-right: 2px; }
.pg-chat-log:empty { display: none; }
/* A spacer keeps a short transcript at the bottom and gives way when it grows. */
.pg-chat-log::before { content: ''; flex: 1 1 auto; }
/* The page gives every paragraph of a side panel a bottom margin; here each piece sets its own distance from the one above. */
.pg-chat .pg-chat-log > :is(p, div, details) { margin: 10px 0 0; }
.pg-chat .pg-chat-log > :first-child { margin-top: 0; }
.pg-chat-msg { white-space: pre-wrap; overflow-wrap: anywhere; }
.pg-chat-msg[data-from='reader'] { align-self: flex-end; max-width: 86%; padding: 8px 11px; border-radius: 10px 10px 2px 10px; background: var(--pane-label-bg); }
.pg-chat-msg[data-state='unsent'] { opacity: 0.55; }

/* A reply as rich text. The plain reply beside it is what is stored; only one of the two shows. */
.pg-chat-msg[data-from='agent']:has(+ .pg-chat-rich) { display: none; }
.pg-chat .pg-chat-log > .pg-chat-msg[data-from='agent']:first-child + .pg-chat-rich { margin-top: 0; }
.pg-chat-rich { overflow-wrap: anywhere; }
.pg-chat .pg-chat-log .pg-chat-rich > * { margin: 8px 0 0; }
.pg-chat .pg-chat-log .pg-chat-rich > :first-child { margin-top: 0; }
.pg-chat .pg-chat-rich p { white-space: pre-line; }
.pg-chat-rich :is(h4, h5, h6) { font: 600 13px/1.4 var(--font-mono); letter-spacing: 0; text-transform: none; color: var(--fg); }
.pg-chat-rich [data-level='1'] { font-size: 15px; }
.pg-chat-rich [data-level='2'] { font-size: 14px; }
.pg-chat-rich code { padding: 1px 4px; border-radius: 4px; background: var(--pane-label-bg); font: 12px/1.5 var(--font-mono-strict); }
.pg-chat-rich pre { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); overflow-x: auto; white-space: pre; overflow-wrap: normal; }
.pg-chat-rich pre code { padding: 0; background: none; }
/* Room for the marker inside the log, which clips what hangs outside it: a number, its dot and a space, up to two digits. */
.pg-chat .pg-chat-rich ul { padding-left: 2.5ch; }
.pg-chat .pg-chat-rich ol { padding-left: 4.5ch; }
.pg-chat .pg-chat-rich li { margin: 2px 0 0; font-size: inherit; line-height: inherit; }
.pg-chat .pg-chat-log .pg-chat-rich li > :is(p, ul, ol, pre) { margin: 4px 0 0; }
.pg-chat-rich a { color: var(--accent); text-underline-offset: 2px; }
.pg-chat-rich blockquote { padding-left: 10px; border-left: 2px solid var(--chat-line); color: var(--chat-ink2); }
.pg-chat .pg-chat-log .pg-chat-rich blockquote > * { margin: 6px 0 0; }
.pg-chat .pg-chat-log .pg-chat-rich blockquote > :first-child { margin-top: 0; }
.pg-chat-rich hr { height: 0; border: 0; border-top: 1px solid var(--border); }
.pg-chat-table { overflow-x: auto; }
.pg-chat-rich table { border-collapse: collapse; font: 12px/1.5 var(--font-mono-strict); }
.pg-chat-rich :is(th, td) { padding: 3px 9px; border: 1px solid var(--border); text-align: left; white-space: nowrap; }
.pg-chat-rich th { background: var(--pane-label-bg); font-weight: 600; }

/* before the first message */
.pg-chat-empty { display: flex; flex-direction: column; justify-content: space-between; gap: 14px; flex: 1 1 0; min-height: 0; overflow-y: auto; }
.pg-chat-empty:has(+ .pg-chat-log:not(:empty)) { display: none; }
.pg-chat-empty h4 { margin: 0 0 6px; font: 400 24px/1.2 var(--font-prose); letter-spacing: 0; color: var(--fg); }
.pg-chat .pg-chat-empty p { margin: 0; color: var(--chat-ink2); }
.pg-chat-starters { display: flex; flex-direction: column; gap: 8px; }
.pg-chat-starter { display: grid; grid-template-columns: 16px 1fr; column-gap: 10px; align-items: start; width: 100%; box-sizing: border-box; padding: 9px 10px; border: 1px solid var(--chat-line); border-radius: 8px; background: var(--bg); color: var(--fg); font: 13px/1.4 var(--font-mono); text-align: left; cursor: pointer; }
.pg-chat-starter::before { width: 16px; height: 16px; margin-top: 1px; color: var(--accent); grid-row: span 2; }
.pg-chat-starter[data-starter='explain'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z'/%3E%3Cpath d='M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'/%3E%3C/svg%3E"); }
.pg-chat-starter[data-starter='build'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'/%3E%3Cpath d='M18 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'/%3E%3Cpath d='M9 12h6'/%3E%3C/svg%3E"); }
.pg-chat-starter[data-starter='table'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5 9-10'/%3E%3C/svg%3E"); }
.pg-chat-starter span { grid-column: 2; font-size: 12px; color: var(--chat-ink2); }
.pg-chat-starter:hover { border-color: var(--accent); }
.pg-chat-starter:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

/* the steps of one message: one bordered list, a line a step */
.pg-chat-work, .pg-chat-step { padding: 0 10px; border: solid var(--border); border-width: 0 1px; background: var(--bg); font-size: 12px; }
.pg-chat-work { display: flex; align-items: center; min-height: 28px; padding-top: 2px; border-top-width: 1px; border-radius: 8px 8px 0 0; color: var(--chat-ink2); }
.pg-chat-step { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5 9-10'/%3E%3C/svg%3E"); display: flex; align-items: center; gap: 8px; min-height: 24px; overflow-wrap: anywhere; font-family: var(--font-mono-strict); font-size: 11.5px; }
.pg-chat .pg-chat-log > .pg-chat-step { margin-top: 0; }
.pg-chat .pg-chat-log > :not(.pg-chat-work):not(.pg-chat-step) + .pg-chat-step { margin-top: 10px; }
:not(.pg-chat-work):not(.pg-chat-step) + .pg-chat-step, .pg-chat-step:first-child { padding-top: 4px; border-top-width: 1px; border-radius: 8px 8px 0 0; }
.pg-chat-step:not(:has(+ .pg-chat-step)) { padding-bottom: 5px; border-bottom-width: 1px; border-bottom-left-radius: 8px; border-bottom-right-radius: 8px; }
.pg-chat-step::before { width: 14px; height: 14px; color: var(--term-ok); }
.pg-chat-step[data-result]::after { content: attr(data-result); flex: none; margin-left: auto; white-space: nowrap; color: var(--chat-ink2); font-family: var(--font-mono); }
.pg-chat .pg-chat-step[data-state='running']::before, .pg-chat .pg-chat-wait::before, .pg-chat .pg-chat-state[data-state='cold_start']::before { background: none; -webkit-mask: none; mask: none; box-sizing: border-box; width: 12px; height: 12px; border: 2px solid var(--accent); border-right-color: transparent; border-radius: 50%; animation: pg-chat-spin 0.9s linear infinite; }
.pg-chat-step[data-state='failed'], .pg-chat-step[data-state='declined'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 6l12 12'/%3E%3Cpath d='M18 6L6 18'/%3E%3C/svg%3E"); color: var(--danger); }
.pg-chat-step[data-state='failed']::before, .pg-chat-step[data-state='declined']::before { color: var(--danger); }
.pg-chat-step[data-state='not_run'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 12h12'/%3E%3C/svg%3E"); color: var(--chat-ink2); }
.pg-chat-step[data-state='not_run']::before { color: var(--chat-ink2); }
@keyframes pg-chat-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .pg-chat *::before { animation: none !important; } }

/* notes and states: what happened, what stands, at most one thing to do */
.pg-chat-note { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--chat-ink2); font-size: 12px; }
.pg-chat-note[data-kind='error'] { border-color: var(--danger); color: var(--fg); }
.pg-chat-kept { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5 9-10'/%3E%3C/svg%3E"); display: flex; align-items: center; gap: 8px; color: var(--fg); overflow-wrap: anywhere; }
.pg-chat-kept::before { width: 14px; height: 14px; color: var(--term-ok); }
.pg-chat-kept[data-kept='reverted'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 14L4 9l5-5'/%3E%3Cpath d='M4 9h10a6 6 0 0 1 0 12h-3'/%3E%3C/svg%3E"); }
.pg-chat-kept[data-kept='reverted']::before { color: var(--chat-ink2); }
.pg-chat-state { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 4l9 16H3z'/%3E%3Cpath d='M12 10v4'/%3E%3Cpath d='M12 17v.5'/%3E%3C/svg%3E"); position: relative; display: block; padding: 12px 12px 12px 37px; border-color: var(--chat-line); font-size: 13px; line-height: 1.45; color: var(--fg); }
.pg-chat-state::before { position: absolute; left: 12px; top: 13px; width: 17px; height: 17px; color: var(--chat-line); }
.pg-chat-state[data-kind='error'] { border-color: var(--danger); }
.pg-chat-state[data-kind='error']::before { color: var(--danger); }
.pg-chat-state:is([data-state='DAILY_LIMIT'], [data-state='MONTHLY_CEILING'], [data-state='FREE_TIER_EXHAUSTED'], [data-state='RATE_LIMITED']) { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z'/%3E%3Cpath d='M12 7v5l3 2'/%3E%3C/svg%3E"); }
.pg-chat-state:is([data-state='STREAM_DROPPED'], [data-state='interrupted']) { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 12a8 8 0 1 1-3-6.2'/%3E%3Cpath d='M20 4v5h-5'/%3E%3C/svg%3E"); }
.pg-chat-state[data-state='stopped'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10H7z'/%3E%3C/svg%3E"); }
.pg-chat-state:is([data-state='STREAM_DROPPED'], [data-state='interrupted'], [data-state='round_cap']) { border-color: var(--chat-warn); }
.pg-chat-state:is([data-state='STREAM_DROPPED'], [data-state='interrupted'], [data-state='round_cap'])::before { color: var(--chat-warn); }
.pg-chat-state[data-state='UNAUTHENTICATED'] { padding-left: 12px; border-color: var(--accent); }
.pg-chat-state[data-state='UNAUTHENTICATED']::before { content: none; }
.pg-chat-state strong { font-weight: 600; color: var(--fg); }
.pg-chat-state strong + span { color: var(--fg); }
.pg-chat-state strong + span::before { content: ' '; }
.pg-chat-state span + span { display: block; margin: 8px 0 0 -25px; font-size: 12px; color: var(--chat-ink2); }
.pg-chat-state[data-state='UNAUTHENTICATED'] strong { display: block; margin-bottom: 6px; }
.pg-chat-state[data-state='UNAUTHENTICATED'] span { font-size: 12px; color: var(--chat-ink2); }
.pg-chat-state[data-state='UNAUTHENTICATED'] strong + span::before { content: none; }
.pg-chat-state[data-state='UNAUTHENTICATED'] span + span { margin-left: 0; }
.pg-chat-state .pg-btn { margin: 10px 0 0 -25px; }
.pg-chat-state .pg-btn + .pg-btn { margin-left: 6px; }
.pg-chat .pg-chat-state .pg-chat-costs { display: block; margin: 8px 0 0 -25px; font-size: 12px; color: var(--chat-ink2); }
.pg-chat-state .pg-chat-costs::before { content: none; }
.pg-chat .pg-chat-state .pg-chat-break { display: block; height: 0; margin: 0; }
.pg-chat-state .pg-chat-break::before { content: none; }
.pg-chat-state:is([data-state='VERSION_MISMATCH'], [data-state='UPSTREAM_UNAVAILABLE']) { border-color: var(--chat-warn); }
.pg-chat-state:is([data-state='VERSION_MISMATCH'], [data-state='UPSTREAM_UNAVAILABLE'])::before { color: var(--chat-warn); }
.pg-chat-state[data-state='VERSION_MISMATCH'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 12a8 8 0 1 1-3-6.2'/%3E%3Cpath d='M20 4v5h-5'/%3E%3C/svg%3E"); }
.pg-chat-state[data-state='UPSTREAM_UNAVAILABLE'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z'/%3E%3Cpath d='M12 7v5l3 2'/%3E%3C/svg%3E"); }
.pg-chat-state[data-state='REFUSED'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10H7z'/%3E%3C/svg%3E"); border-color: var(--chat-line); }
.pg-chat-state[data-state='REFUSED']::before { color: var(--chat-line); }
.pg-chat-reqid { display: flex; align-items: center; gap: 6px; margin: 8px 0 0 -25px; color: var(--chat-ink2); font-size: 11px; }
.pg-chat-reqid code { color: var(--fg); font: 11px/1.5 var(--font-mono-strict); overflow-wrap: anywhere; }
.pg-chat-copy { height: 20px; padding: 0 6px; border: 1px solid var(--chat-line); border-radius: 4px; background: var(--bg); color: var(--fg); font: 11px/1 var(--font-mono); cursor: pointer; }
.pg-chat-copy:hover { border-color: var(--accent); }
.pg-chat-copy:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.pg-chat-state[data-state='cold_start'] { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 9px; padding: 0; border: 0; background: none; }
.pg-chat-state[data-state='cold_start']::before { position: static; }
.pg-chat-state[data-state='cold_start'] strong { font-weight: 400; white-space: nowrap; }
.pg-chat-state[data-state='cold_start'] span { font-size: 12px; color: var(--chat-ink2); }
.pg-chat-state[data-state='cold_start'] strong + span::before { content: none; }
.pg-chat-divider { display: flex; align-items: center; gap: 8px; color: var(--chat-ink2); font-size: 11.5px; }
.pg-chat-divider::before, .pg-chat-divider::after { content: ''; flex: 1; border-top: 1px solid var(--border); }
.pg-chat-handnote { color: var(--chat-ink2); font-size: 11.5px; }
.pg-chat-handnote summary { cursor: pointer; }
.pg-chat-handnote pre { margin: 6px 0 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); white-space: pre-wrap; overflow-wrap: anywhere; font: 11.5px/1.5 var(--font-mono-strict); }

/* cards: a change to keep or revert, and the questions the agent must ask */
.pg-chat-card { display: flex; flex-direction: column; gap: 8px; flex: none; padding: 12px; border: 1px solid var(--accent); border-radius: 8px; background: var(--bg); }
.pg-chat > .pg-chat-note { margin: 0; }
.pg-chat .pg-chat-card p { margin: 0; color: var(--chat-ink2); font-size: 12px; }
.pg-chat-card strong { font-weight: 600; font-size: 12.5px; overflow-wrap: anywhere; }
.pg-chat-card[data-card='review'][data-warned='true'] { border-color: var(--chat-warn); }
.pg-chat .pg-chat-card[data-card='review'] [data-action='revert-anyway'] { border-color: var(--danger); color: var(--danger); }
.pg-chat-card :is(.pg-chat-files, .pg-chat-alsos) { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; font-size: 12px; }
.pg-chat-card .pg-chat-files { max-height: 190px; overflow-y: auto; border: 1px solid color-mix(in srgb, var(--fg) 14%, var(--bg)); border-radius: 6px; }
.pg-chat-file { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 4px 8px; }
.pg-chat-file + :is(.pg-chat-file, .pg-chat-more) { border-top: 1px solid color-mix(in srgb, var(--fg) 14%, var(--bg)); }
.pg-chat-file code { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg); font: 12px/1.5 var(--font-mono-strict); }
.pg-chat-tag { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 6px; border: 1px solid var(--chat-line); border-radius: 999px; color: var(--chat-ink2); font-size: 10.5px; line-height: 16px; }
.pg-chat-file[data-status='new'] .pg-chat-tag { border-color: var(--accent); color: var(--accent); }
.pg-chat-file[data-status='deleted'] .pg-chat-tag { border-color: var(--danger); color: var(--danger); }
.pg-chat-file[data-status='deleted'] code { text-decoration: line-through; }
.pg-chat-lines { display: flex; gap: 6px; flex: none; margin-left: auto; font: 11px/1.5 var(--font-mono-strict); font-variant-numeric: tabular-nums; }
.pg-chat-lines [data-sign='added'] { color: var(--accent); }
.pg-chat-lines [data-sign='removed'] { color: var(--danger); }
.pg-chat-more { padding: 4px 8px; color: var(--chat-ink2); }
.pg-chat .pg-chat-card .pg-chat-also { margin-top: 2px; color: var(--fg); font-weight: 600; font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; }
.pg-chat-alsos li { padding-left: 14px; color: var(--chat-ink2); background: linear-gradient(currentColor, currentColor) 3px 0.75em / 5px 1px no-repeat; }
/* Deleting is the one answer that removes something: the card and its button say so in colour. */
.pg-chat-card[data-card='ask'][data-kind='delete_files'] { border-color: var(--danger); }
.pg-chat .pg-chat-card[data-kind='delete_files'] [data-action='allow'] { background: var(--danger); border-color: var(--danger); color: var(--bg); }
.pg-chat-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; flex: none; }
.pg-chat-row:not(:has(> :not([hidden]))) { display: none; }
.pg-chat :is(.pg-chat-card, .pg-chat-state, .pg-chat-row) .pg-btn { height: 26px; padding: 0 10px; gap: 6px; font-size: 12.5px; }
.pg-chat [data-action='keep'] { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5 9-10'/%3E%3C/svg%3E"); }
.pg-chat :is([data-action='continue'], .pg-chat-retry) { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 12a8 8 0 1 1-3-6.2'/%3E%3Cpath d='M20 4v5h-5'/%3E%3C/svg%3E"); }
.pg-chat :is([data-action='keep'], [data-action='continue'], .pg-chat-retry)::before { width: 14px; height: 14px; }
.pg-chat .pg-chat-state [data-action='continue'], .pg-chat .pg-chat-retry { background: var(--accent); border-color: var(--accent); color: var(--bg); }
.pg-chat-wait { display: flex; align-items: center; gap: 8px; }

/* the composer */
.pg-chat-composer { display: flex; align-items: flex-end; gap: 6px; flex: none; padding: 8px 8px 8px 10px; border: 1px solid var(--chat-line); border-radius: 8px; background: var(--bg); }
.pg-chat-composer:focus-within { border-color: var(--accent); }
.pg-chat-composer:has(.pg-chat-input:disabled) { background: var(--pane-label-bg); }
.pg-chat-input { flex: 1; min-width: 0; min-height: 44px; max-height: 40vh; resize: none; field-sizing: content; box-sizing: border-box; padding: 0; border: 0; outline: 0; background: transparent; color: var(--fg); font: inherit; }
.pg-chat-input::placeholder { color: var(--chat-ink2); opacity: 1; }
.pg-chat .pg-chat-send, .pg-chat .pg-chat-stop { flex: none; min-width: 28px; height: 28px; padding: 0; border: 0; border-radius: 6px; }
.pg-chat-send { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 19V5'/%3E%3Cpath d='M6 11l6-6 6 6'/%3E%3C/svg%3E"); }
.pg-chat .pg-chat-stop { --chat-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10H7z'/%3E%3C/svg%3E"); background: var(--fg); color: var(--bg); }
.pg-chat-send::before, .pg-chat-stop::before { width: 16px; height: 16px; }
.pg-chat .pg-chat-send:disabled, .pg-chat-composer:has(.pg-chat-input:placeholder-shown) .pg-chat-send:not([data-wait]) { background: var(--chat-line); opacity: 1; }
.pg-chat .pg-chat-send[data-wait] { padding: 0 10px; border: 1px solid var(--chat-line); background: var(--bg); color: var(--chat-ink2); font-size: 12.5px; }
.pg-chat-send[data-wait]::before { content: none; }
/* The countdown needs the width: it takes a line of its own under the message. */
.pg-chat-composer:has(.pg-chat-send[data-wait]) { flex-wrap: wrap; justify-content: flex-end; }
.pg-chat-composer:has(.pg-chat-send[data-wait]) .pg-chat-input { flex-basis: 100%; }
.pg-chat-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 10px; white-space: nowrap; flex: none; margin: -2px 0 0; color: var(--chat-ink2); font-size: 11.5px; }
.pg-chat .pg-chat-foot p { margin: 0; color: inherit; font-size: inherit; }
/* Few messages left today: the count takes the line, in the warning colour, with the time it starts again. */
.pg-chat .pg-chat-foot .pg-chat-meta[data-low] { margin-left: auto; color: var(--chat-warn); font-weight: 600; }
.pg-chat-foot:has(.pg-chat-meta[data-low]) > p:first-child { display: none; }
`;

const END_NOTE: Partial<Record<EndReason, string>> = {
  output_cap: 'The reply was cut off at the output limit.',
  chat_full: 'This chat is full. Start a new chat to continue; the project keeps its changes.',
};

/** Before the first message: what the agent does, and three ways to begin. */
export const EMPTY_TEXT = {
  title: 'Describe a circuit. Watch it get built.',
  body: 'The agent writes circ, compiles it, and checks it on the Bench. Every change comes with a checkpoint you can revert to.',
  starters: [
    { key: 'explain', title: 'Explain this circuit', hint: 'Walk the signal from the inputs to the outputs', prompt: 'Explain this circuit: walk the signal from the inputs to the outputs.' },
    // In an untouched project there is nothing to keep apart from: the starter builds in place, and `here` is its prompt.
    { key: 'build', title: 'Build a 4-bit counter', hint: 'Built and checked. It asks before creating a project', prompt: 'Build a 4-bit counter in a new project.', here: 'Build a 4-bit counter.' },
    { key: 'table', title: 'Check it against a truth table', hint: 'Paste or describe the table you expect', prompt: 'Check this circuit against this truth table: ' },
  ],
};

/** In the empty composer. */
export const PLACEHOLDER = 'Ask, or describe a circuit…';
/** The tab's session storage key for a message being written when a sign-in took the reader off the page. */
export const DRAFT_KEY = 'circ.agent.draft';
/** A stored draft, if it is for this project. */
export function readDraft(raw: string | null, project: string): string | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { project?: unknown; text?: unknown } | null;
    return value && value.project === project && typeof value.text === 'string' && value.text !== '' ? value.text : null;
  } catch { return null; }
}

/** Beside the step that asked for a new project, when the work stays in the open one: by the reader's answer, or unasked in an untouched project. */
export const USED_OPEN_PROJECT = 'using this project';

/** Under the composer. */
export const FOOT_TEXT = 'Keep or revert every change';

/** Under the round cap's card: what its button costs. */
export const CONTINUE_COSTS = 'Continue uses one more of today’s messages.';

/** The card that offers Keep and Revert, and the warning before a revert that costs the reader their own edits. */
export const REVIEW_TEXT = {
  title: 'Change applied',
  body: 'Revert restores the project as it was.',
  warnTitle: 'Revert your own edits too?',
  warnBody: 'You have edited the project since the agent started. Reverting puts everything back to how it was before the agent began, and your own edits since then are lost too.',
  also: 'Also in this checkpoint',
  yours: 'Your own edits, lost too',
};

/** How many files the card lists before it counts the rest. */
export const REVIEW_FILES = 8;

/** A file's row in the Keep and Revert card: its tag, and the lines it gained and lost. A renamed file says what it was called, and counts lines only if it was edited too. */
export function describeFile(file: FileChange): { tag: string; counts: string } {
  const plus = `+${file.added}`;
  const minus = `−${file.removed}`;
  if (file.status === 'new') return { tag: 'new', counts: plus };
  if (file.status === 'deleted') return { tag: 'deleted', counts: minus };
  if (file.status === 'renamed') return { tag: `was ${file.from ?? ''}`.trim(), counts: file.added + file.removed > 0 ? `${plus} ${minus}` : '' };
  return { tag: 'edited', counts: `${plus} ${minus}` };
}

/** What a checkpoint holds beside files: chip faces, memory images, and which project and file are open. */
export function describeAlso(changes: ChangeList, summary?: Pick<CheckpointSummary, 'projectSwitched' | 'entryChanged'>): string[] {
  return [
    ...changes.faces.map((face) => `Face of ${face.name}`),
    ...changes.preloads.map((image) => `Memory image of ${image.name}`),
    ...(summary?.projectSwitched ? ['The open project'] : []),
    ...(summary?.entryChanged ? ['The open file'] : []),
  ];
}

/** What the panel says about where a chat is kept and who holds it. */
export const KEEPING_TEXT = {
  otherTab: "This project's chat is open in another tab. Use it there, or close that tab to continue here.",
  memory: 'This chat could not be stored. It will not survive a reload.',
  trimmed: 'Earlier parts of this chat were dropped to make room.',
  checkpointDropped: 'The undo point for this project was dropped to make room. The change stands.',
  interrupted: { key: 'interrupted', title: 'The reply was interrupted.', lines: ['The page was reloaded part-way through a reply.', RETRY_SAME] },
  leaving: 'You opened another project.',
  joined: 'An earlier chat in this project ends here',
  notKept: 'The chat you had here could not be kept. This project’s chat is open in another tab, and a project has one chat.',
};

export function describeLeaving(name: string): string { return `The agent is still working. Stop it and open ${name}?`; }

/** The transcript as data: each element with its class, its data and its text, without its buttons. */
export function toNodes(parent: ParentNode): TranscriptNode[] {
  const out: TranscriptNode[] = [];
  for (const element of Array.from(parent.children) as HTMLElement[]) {
    if (element.tagName === 'BUTTON' || element.dataset.transient !== undefined) continue;
    const node: TranscriptNode = { tag: element.tagName.toLowerCase() };
    if (element.className) node.cls = element.className;
    const data = { ...element.dataset } as Record<string, string>;
    if (Object.keys(data).length) node.data = data;
    if (element.children.length) node.kids = toNodes(element); else node.text = element.textContent ?? '';
    out.push(node);
  }
  return out;
}

/** The tags a transcript is made of: a stored one is drawn with these and nothing else. */
const TAGS = new Set(['p', 'div', 'span', 'strong', 'details', 'summary', 'pre']);

export function fromNodes(doc: Document, nodes: TranscriptNode[]): HTMLElement[] {
  return nodes.filter((node) => TAGS.has(node.tag)).map((node) => {
    const element = doc.createElement(node.tag);
    if (node.cls) element.className = node.cls;
    for (const [name, value] of Object.entries(node.data ?? {})) element.dataset[name] = String(value);
    if (node.kids) element.append(...fromNodes(doc, node.kids)); else element.textContent = node.text ?? '';
    if (element.classList.contains('pg-chat-divider')) element.setAttribute('role', 'separator');
    return element;
  });
}

/** What the transcript says where one chat ends and the next begins. */
export const HANDOVER_TEXT = {
  writing: 'Writing notes for a new chat…',
  ready: 'This chat is full. Your next message continues in a new chat.',
  divider: 'Continued in a new chat',
  withNote: 'This chat was full. The new one starts from notes on it and from the project.',
  withoutNote: 'This chat was full, and its notes could not be written. The new one starts from the project alone, so say again anything it should know.',
  carried: ' Your last request carries on there.',
  tooLarge: 'This request did not fit in a new chat either. Ask for it in smaller steps.',
};

export function describeHandover(handover: { note: string | null; carried: boolean }): string {
  return `${handover.note === null ? HANDOVER_TEXT.withoutNote : HANDOVER_TEXT.withNote}${handover.carried ? HANDOVER_TEXT.carried : ''}`;
}

const list = (names: string[]) => names.join(', ');

/** One line for what a revert would undo. */
export function describeChanges(summary: CheckpointSummary): string {
  const parts: string[] = [];
  if (summary.projectsChanged.length) parts.push(`edited ${list(summary.projectsChanged)}`);
  if (summary.projectsAdded.length) parts.push(`created ${list(summary.projectsAdded)}`);
  if (summary.projectsRemoved.length) parts.push(`removed ${list(summary.projectsRemoved)}`);
  if (summary.projectSwitched) parts.push('switched project');
  if (summary.entryChanged) parts.push('changed the open file');
  if (summary.facesChanged) parts.push('changed chip faces');
  if (summary.preloadsChanged) parts.push('changed memory preloads');
  return parts.length ? `The agent ${parts.join(', ')}.` : 'The agent made changes.';
}

/** The line left where the Keep and Revert card was: "Kept · edited Half-adder". */
export function describeSettled(how: 'kept' | 'reverted', changes: string): string {
  const what = changes.replace(/^The agent /, '').replace(/\.$/, '');
  return `${how === 'kept' ? 'Kept' : 'Reverted'} · ${what}`;
}

const and = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** A confirmation in the boards' words: exactly what will happen, and what each answer does. */
export function describeConfirmation(confirmation: Confirmation): { title: string; body: string; yes: string; no: string; waiting: string } {
  const waiting = 'Waiting for your answer…';
  if (confirmation.kind === 'delete_files') {
    const many = confirmation.files.length !== 1;
    return {
      title: `Delete ${and(confirmation.files)}?`,
      body: many ? 'The agent wants to delete these files. Revert brings them back until you keep the change.' : 'The agent wants to delete this file. Revert brings it back until you keep the change.',
      yes: many ? 'Delete files' : 'Delete file', no: 'Don’t delete', waiting,
    };
  }
  return {
    title: `Create a new project “${confirmation.finalName ?? confirmation.name}”?`,
    body: `${confirmation.stays ?? 'This project'} stays as it is. The agent then works only in the new project.`,
    yes: 'Create project', no: 'Use this project', waiting,
  };
}

/** A tool call as one short line: what it was, on what. */
export function describeTool(name: string, input: Record<string, unknown>): string {
  const short = name.replace(/^circ_/, '').replace(/_/g, ' ');
  if (name === 'circ_update_project' && Array.isArray(input.operations)) {
    const ops = input.operations.filter((op): op is Record<string, unknown> => op !== null && typeof op === 'object');
    return ops.map((op) => `${String(op.kind)} ${String(op.name)}${op.kind === 'rename' ? ` → ${String(op.newName)}` : ''}`).join(', ') || short;
  }
  const target = input.name ?? input.file ?? input.memory ?? input.query;
  return typeof target === 'string' ? `${short} ${target}` : short;
}

/** Where the page says the Terms and the Privacy policy are, if it has them. */
function legalLinks(root: HTMLElement): { terms: string; privacy: string } | null {
  const told = root.closest<HTMLElement>('[data-legal-terms][data-legal-privacy]') ?? root.ownerDocument.querySelector<HTMLElement>('[data-legal-terms][data-legal-privacy]');
  return told ? { terms: told.dataset.legalTerms!, privacy: told.dataset.legalPrivacy! } : null;
}

export function mountPanel(root: HTMLElement, agent: DevAgent): { destroy(): void } {
  const doc = root.ownerDocument;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => { const node = doc.createElement(tag); node.className = className; if (text !== undefined) node.textContent = text; return node; };
  const button = (label: string, className = 'pg-btn'): HTMLButtonElement => { const node = make('button', className, label); node.type = 'button'; return node; };

  const style = make('style', '');
  style.textContent = STYLE;
  const block = make('div', 'pg-side-block pg-chat');
  block.dataset.agentChat = '';
  /** A control drawn as an icon: its name stays in the page for a screen reader and for the checks. */
  const hidden = (label: string) => make('span', 'pg-chat-sr', label);
  const head = make('div', 'pg-chat-head');
  const title = make('h3', 'pg-side-title');
  const chatTab = button('Chat', 'pg-chat-tab');
  chatTab.dataset.tab = 'chat';
  title.append(chatTab);
  title.setAttribute('aria-label', agent.badge ? `Chat (${agent.badge})` : 'Chat');
  const empty = make('div', 'pg-chat-empty');
  const pitch = make('div', '');
  pitch.append(make('h4', '', EMPTY_TEXT.title), make('p', '', EMPTY_TEXT.body));
  const starters = make('div', 'pg-chat-starters');
  for (const starter of EMPTY_TEXT.starters) {
    const pick = make('button', 'pg-chat-starter', starter.title);
    pick.type = 'button';
    pick.dataset.starter = starter.key;
    pick.append(make('span', '', starter.hint));
    // A starter fills the composer and sends nothing: the reader finishes the sentence.
    const fill = (prompt: string) => { if (input.disabled) return; input.value = prompt; input.focus(); input.setSelectionRange(input.value.length, input.value.length); };
    pick.addEventListener('click', () => {
      const here = 'here' in starter ? starter.here : undefined;
      if (!here || !agent.project) { fill(starter.prompt); return; }
      void agent.project().then((open) => fill(open?.untouched ? here : starter.prompt), () => fill(starter.prompt));
    });
    starters.append(pick);
  }
  empty.append(pitch, starters);
  const log = make('div', 'pg-chat-log');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-live', 'polite');
  const ask = make('div', 'pg-chat-card');
  ask.hidden = true;
  ask.dataset.card = 'ask';
  const leave = make('div', 'pg-chat-card');
  leave.hidden = true;
  leave.dataset.card = 'leave';
  const held = make('p', 'pg-chat-note');
  held.hidden = true;
  held.dataset.keeping = '';
  const review = make('div', 'pg-chat-card');
  review.hidden = true;
  review.dataset.card = 'review';
  const input = make('textarea', 'pg-chat-input');
  // A sign-in leaves the page. What was being written waits in the tab's storage and is put back on return.
  const tabStorage = (): Storage | null => { try { return doc.defaultView?.sessionStorage ?? null; } catch { return null; } };
  const keepDraft = () => { try { if (input.value.trim() !== '') tabStorage()?.setItem(DRAFT_KEY, JSON.stringify({ project: agent.state().project, text: input.value })); } catch { /* the draft is lost, nothing more */ } };
  const takeDraft = () => {
    try {
      const draft = readDraft(tabStorage()?.getItem(DRAFT_KEY) ?? null, agent.state().project);
      tabStorage()?.removeItem(DRAFT_KEY);
      if (draft !== null && input.value === '') input.value = draft;
    } catch { /* no storage, no draft */ }
  };
  takeDraft();
  input.setAttribute('aria-label', 'Message to the agent');
  input.placeholder = PLACEHOLDER;
  input.rows = 2;
  const send = button('', 'pg-btn pg-btn-primary pg-chat-send');
  send.dataset.action = 'send';
  const sendLabel = hidden('Send');
  send.append(sendLabel);
  /** What Send reads. While a rate limit runs down the words are shown; otherwise the arrow stands for them. */
  const labelSend = (text: string, waiting: boolean) => { sendLabel.textContent = text; sendLabel.className = waiting ? '' : 'pg-chat-sr'; if (waiting) send.dataset.wait = ''; else delete send.dataset.wait; send.title = waiting ? '' : text; };
  labelSend('Send', false);
  const stop = button('', 'pg-btn pg-chat-stop');
  stop.append(hidden('Stop'));
  stop.title = 'Stop';
  stop.hidden = true;
  const retry = button('Try again', 'pg-btn pg-chat-retry');
  retry.hidden = true;
  const fresh = button('', 'pg-chat-new');
  fresh.append(hidden('New chat'));
  fresh.title = 'New chat';
  // Sign-in, when the agent has it: its card and the terms sit under the transcript, the account on a tab of its own.
  const showView = (view: 'chat' | 'account') => { if (view === 'account') block.dataset.view = 'account'; else delete block.dataset.view; };
  const account: AccountView | null = agent.auth ? mountAccount(doc, agent.auth, { showChat: () => showView('chat'), showAccount: () => showView('account'), onChange: () => refresh(), beforeLeave: () => keepDraft(), legal: legalLinks(root) }) : null;
  chatTab.addEventListener('click', () => showView('chat'));
  let locked = false;
  // The development page says what it is. The hosted build is given no badge.
  const badge = agent.badge ? make('span', '', agent.badge) : null;
  head.append(title, ...(account ? [account.tab] : []), ...(badge ? [badge] : []));
  // New chat belongs with the panel's own controls, beside Close; a panel without that header keeps it here.
  const close = root.closest('[data-side-panel]')?.querySelector('.pg-side-head .pg-side-close');
  if (close) close.before(fresh); else head.append(fresh);
  const controls = make('div', 'pg-chat-row');
  controls.append(retry);
  const composer = make('div', 'pg-chat-composer');
  composer.append(input, send, stop);
  const foot = make('div', 'pg-chat-foot');
  const meta = make('p', 'pg-chat-meta');
  foot.append(make('p', '', FOOT_TEXT), meta);
  block.append(style, head, empty, log, ...(account ? [account.gate] : []), ask, leave, review, held, controls, composer, foot, ...(account ? [account.page] : []));
  root.prepend(block);

  // Replies are drawn as rich text beside the plain text they arrived as. The
  // plain element is the transcript's, and is what is stored; the rich one is
  // redrawn from it whenever it changes and is never stored.
  const drawn = new WeakMap<HTMLElement, string>();
  // The transcript follows its end until the reader scrolls away from it: a
  // reply growing, or a card opening under the log, does not hide the newest line.
  let atEnd = true;
  log.addEventListener('scroll', () => { atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 48; });
  const follow = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => { if (atEnd) log.scrollTop = log.scrollHeight; });
  follow?.observe(log);
  function enrich(): void {
    let changed = false;
    for (const child of Array.from(log.children) as HTMLElement[]) {
      const rich = child.classList.contains('pg-chat-rich');
      const reply = child.classList.contains('pg-chat-msg') && child.dataset.from === 'agent';
      // A rich element whose reply is gone goes with it.
      if (rich) { const before = child.previousElementSibling as HTMLElement | null; if (!before || !before.classList.contains('pg-chat-msg') || before.dataset.from !== 'agent') { child.remove(); changed = true; } continue; }
      if (!reply) continue;
      let beside = child.nextElementSibling as HTMLElement | null;
      if (!beside || !beside.classList.contains('pg-chat-rich')) {
        beside = make('div', 'pg-chat-rich');
        beside.dataset.transient = '';
        child.after(beside);
      }
      const said = child.textContent ?? '';
      if (drawn.get(beside) === said) continue;
      drawn.set(beside, said);
      beside.replaceChildren(...drawMarkdown(doc, parseMarkdown(said)));
      changed = true;
    }
    if (atEnd) log.scrollTop = log.scrollHeight;
  }
  let enriching = false;
  const watcher = new MutationObserver(() => {
    if (enriching) return;
    enriching = true;
    queueMicrotask(() => { try { enrich(); } finally { watcher.takeRecords(); enriching = false; } });
  });
  watcher.observe(log, { childList: true, characterData: true, subtree: true });

  let streaming: HTMLElement | null = null;
  /** The line that says a chat's notes are being written, while it is shown. */
  let writing: HTMLElement | null = null;
  let shown = '';
  let cost = 0;
  let priced = true;
  let rounds = 0;
  const steps = new Map<string, HTMLElement>();
  /** The line above the steps of the current message, and what it counts. */
  let work: { node: HTMLElement; tools: number } | null = null;
  let turnStarted = 0;
  const counted = (line: HTMLElement): HTMLElement => {
    if (!work) { const node = make('p', 'pg-chat-work'); node.dataset.work = 'working'; log.insertBefore(node, line); work = { node, tools: 0 }; }
    work.tools += 1;
    work.node.textContent = describeWork('working', work.tools);
    return line;
  };
  // What the current message has come to, for the words of a turn that ends short.
  let answered = 0;
  /** Calls of the reader's last message that were answered, across every Retry of it: what decides whether the service counted the message. */
  let replies = 0;
  /** The call now running has begun to answer. */
  let heard = false;
  let unchecked = 0;
  let lastCheck: Standing['check'] = null;
  /** The reader's message of the current turn: its text and its place in the transcript. */
  let pending: { text: string; bubble: HTMLElement } | null = null;
  let ended: Extract<LoopEvent, { type: 'end' }> | null = null;
  /** The reader is leaving for another project and agreed to stop the turn for it. */
  let leaving = false;
  let waking: HTMLElement | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Seconds until a rate limit lets the reader send again. */
  let wait = 0;
  let waitTimer: ReturnType<typeof setInterval> | null = null;
  const standing = (): Standing => ({ changed: agent.state().checkpoint.open, check: lastCheck, unchecked });
  const awake = () => { if (wakeTimer !== null) clearTimeout(wakeTimer); wakeTimer = null; waking?.remove(); waking = null; };
  const endWait = () => { if (waitTimer !== null) clearInterval(waitTimer); waitTimer = null; wait = 0; labelSend('Send', false); };
  const startWait = (seconds: number) => {
    endWait();
    wait = seconds;
    labelSend(sendAgainIn(wait), true);
    waitTimer = setInterval(() => { wait = Math.max(0, wait - 1); labelSend(sendAgainIn(wait), true); if (wait === 0 && waitTimer !== null) { clearInterval(waitTimer); waitTimer = null; } refresh(); }, 1000);
  };
  /** A state of the panel: a title, what it means, and at most one thing to do about it. */
  /** A card's first line runs on from its title, so a button after a one-line card would sit in the text. This starts a new line. Shown and not stored. */
  const lineBreak = () => { const gap = make('span', 'pg-chat-break'); gap.dataset.transient = ''; return gap; };
  const showState = (state: PanelState, kind: 'info' | 'error'): HTMLElement => {
    const node = make('div', 'pg-chat-note pg-chat-state');
    node.dataset.kind = kind;
    node.dataset.state = state.key;
    node.append(make('strong', '', state.title), ...state.lines.map((line) => make('span', '', line)));
    if (state.action === 'continue') {
      const go = button('Continue');
      go.dataset.action = 'continue';
      go.addEventListener('click', () => { go.remove(); void submit('Continue.'); });
      // Continue is a message of its own, and is counted as one.
      const costs = make('span', 'pg-chat-costs', CONTINUE_COSTS);
      costs.dataset.transient = '';
      node.append(costs, go);
    }
    if (state.action === 'reload') {
      const again = button('Reload', 'pg-btn pg-btn-primary');
      again.dataset.action = 'reload';
      again.addEventListener('click', () => doc.defaultView?.location.reload());
      node.append(lineBreak(), again);
    }
    if (state.report) {
      const report = button('Report a problem');
      report.dataset.action = 'report';
      // The address carries the error's code and, once known, the request id; nothing else.
      report.dataset.href = reportUrl(state.key, null);
      report.addEventListener('click', () => doc.defaultView?.open(report.dataset.href, '_blank', 'noopener'));
      node.append(report);
    }
    return add(node);
  };
  /** Retry sits inside the card it answers. With no card to sit in, it stays above the composer. */
  const offerRetry = (label: string, card: HTMLElement | null) => {
    retry.textContent = label;
    retry.hidden = false;
    if (card) card.append(lineBreak(), retry); else controls.append(retry);
  };
  /** The id of a refused call, small, with a way to copy it. Shown and not stored. */
  const showRequestId = (card: HTMLElement, id: string) => {
    const row = make('div', 'pg-chat-reqid');
    row.dataset.transient = '';
    row.dataset.requestId = id;
    const copy = button(REQUEST_ID_TEXT.copy, 'pg-chat-copy');
    copy.dataset.action = 'copy-request-id';
    copy.addEventListener('click', () => { void doc.defaultView?.navigator.clipboard?.writeText(id).then(() => { copy.textContent = REQUEST_ID_TEXT.copied; }, () => undefined); });
    row.append(doc.createTextNode(`${REQUEST_ID_TEXT.label} `), make('code', '', id), copy);
    row.title = REQUEST_ID_TEXT.quote;
    // Above the card's buttons, under its words.
    const first = card.querySelector('.pg-btn');
    if (first) first.before(row); else card.append(row);
  };
  const add = (node: HTMLElement) => { log.append(node); log.scrollTop = log.scrollHeight; return node; };
  const note = (text: string, kind: 'info' | 'error' = 'info') => { const node = make('p', 'pg-chat-note', text); node.dataset.kind = kind; return add(node); };

  function refresh(): void {
    const state = agent.state();
    send.hidden = state.busy;
    stop.hidden = !state.busy;
    const closed = state.readOnly || state.loading;
    // Signed out, or not yet agreed: the composer waits, and says for what.
    const lock = account ? account.sync() : null;
    const auth = agent.auth?.state().status ?? 'off';
    if (auth === 'off') delete block.dataset.auth; else block.dataset.auth = auth;
    if (auth !== 'signed_in') showView('chat');
    if (lock) input.placeholder = lock.placeholder; else if (locked) input.placeholder = PLACEHOLDER;
    locked = lock !== null;
    input.disabled = state.full || closed || locked;
    send.disabled = state.full || wait > 0 || closed || locked;
    fresh.disabled = state.busy || closed;
    retry.disabled = closed;
    // Where the chat is kept is said only when it is not where the reader would expect.
    const keeping = state.readOnly ? KEEPING_TEXT.otherTab : state.kept === 'memory' && log.childElementCount > 0 ? KEEPING_TEXT.memory : '';
    held.hidden = keeping === '';
    held.textContent = keeping;
    held.dataset.keeping = state.readOnly ? 'other-tab' : keeping ? 'memory' : '';
    const usage = agent.auth?.usage() ?? null;
    // Calls and what they cost are the development page's to show. The hosted page says only what is left.
    const calls = rounds === 0 || state.hosted ? '' : `${rounds} model call${rounds === 1 ? '' : 's'}${priced ? ` · $${cost.toFixed(4)}` : ''}`;
    if (badge) badge.hidden = state.hosted;
    meta.textContent = lock ? lock.foot : [usage ? describeLeft(usage, Date.now()) : '', calls].filter((part) => part !== '').join(' · ');
    if (usage && !lock) meta.dataset.left = String(usage.today.left); else delete meta.dataset.left;
    if (usage && !lock && isLow(usage)) meta.dataset.low = ''; else delete meta.dataset.low;
    renderReview(state.busy, state.checkpoint);
  }

  /** One line where the card was, saying which way the change went. It is shown and not stored. */
  function settled(how: 'kept' | 'reverted', changes: string): void {
    const line = make('p', 'pg-chat-note pg-chat-kept', describeSettled(how, changes));
    line.dataset.kept = how;
    line.dataset.transient = '';
    add(line);
  }

  /** The files of a change, each with its tag and lines, then what else the checkpoint holds. */
  function listChanges(changes: ChangeList, summary?: CheckpointSummary, heading?: string): HTMLElement[] {
    const out: HTMLElement[] = [];
    const many = new Set(changes.files.map((file) => file.projectId)).size > 1;
    if (heading && (changes.files.length > 0 || describeAlso(changes).length > 0)) out.push(make('p', 'pg-chat-also', heading));
    if (changes.files.length > 0) {
      const files = make('ul', 'pg-chat-files');
      for (const file of changes.files.slice(0, REVIEW_FILES)) {
        const { tag, counts } = describeFile(file);
        const row = make('li', 'pg-chat-file');
        row.dataset.status = file.status;
        const name = make('code', '', many ? `${file.project} / ${file.path}` : file.path);
        name.title = `${file.project} / ${file.path}`;
        row.append(name, make('span', 'pg-chat-tag', tag));
        if (counts) {
          const lines = make('span', 'pg-chat-lines');
          for (const part of counts.split(' ')) { const count = make('span', '', part); count.dataset.sign = part.startsWith('+') ? 'added' : 'removed'; lines.append(count); }
          row.append(lines);
        }
        files.append(row);
      }
      if (changes.files.length > REVIEW_FILES) { const rest = changes.files.length - REVIEW_FILES; files.append(make('li', 'pg-chat-more', `and ${rest} more file${rest === 1 ? '' : 's'}`)); }
      out.push(files);
    }
    const also = describeAlso(changes, summary);
    if (also.length > 0) {
      if (!heading) out.push(make('p', 'pg-chat-also', REVIEW_TEXT.also));
      const list = make('ul', 'pg-chat-alsos');
      for (const item of also) list.append(make('li', '', item));
      out.push(list);
    }
    return out;
  }

  function renderReview(busy: boolean, checkpoint: ReturnType<DevAgent['state']>['checkpoint']): void {
    // Keep and Revert are offered once the agent has stopped: reverting under a running turn would race it.
    if (busy || !checkpoint.open || !checkpoint.summary) { review.hidden = true; review.replaceChildren(); delete review.dataset.warned; shown = ''; return; }
    if (!review.hidden && review.dataset.warned === 'true') return;
    // Drawn again only when what it says changes: a button replaced under the pointer loses its click.
    const text = describeChanges(checkpoint.summary);
    const details = agent.checkpointDetails?.() ?? null;
    const key = `${text}\n${details ? JSON.stringify([details.files, details.faces, details.preloads]) : ''}`;
    if (!review.hidden && shown === key) return;
    shown = key;
    review.hidden = false;
    const keep = button('Keep', 'pg-btn pg-btn-primary');
    const revert = button('Revert');
    keep.dataset.action = 'keep';
    revert.dataset.action = 'revert';
    const row = make('div', 'pg-chat-row');
    row.append(keep, revert);
    review.replaceChildren(make('strong', '', REVIEW_TEXT.title), make('p', '', `${text} ${REVIEW_TEXT.body}`), ...(details ? listChanges(details, checkpoint.summary) : []), row);
    keep.addEventListener('click', () => { agent.keep(); settled('kept', text); refresh(); });
    revert.addEventListener('click', () => {
      const outcome = agent.revert();
      if (outcome.reverted || !outcome.readerChanges) { if (outcome.reverted) settled('reverted', text); refresh(); return; }
      // The reader edited too. Nothing was undone; say what a revert costs, and ask.
      review.dataset.warned = 'true';
      shown = '';
      const mine = agent.checkpointDetails?.()?.reader ?? null;
      const anyway = button('Revert anyway');
      const cancel = button('Cancel', 'pg-btn pg-btn-primary');
      anyway.dataset.action = 'revert-anyway';
      cancel.dataset.action = 'cancel-revert';
      const choices = make('div', 'pg-chat-row');
      choices.append(cancel, anyway);
      review.replaceChildren(make('strong', '', REVIEW_TEXT.warnTitle), make('p', '', REVIEW_TEXT.warnBody), ...(mine ? listChanges(mine, undefined, REVIEW_TEXT.yours) : []), choices);
      anyway.addEventListener('click', () => { const undone = agent.revert({ discardReaderChanges: true }); if (undone.reverted) settled('reverted', text); delete review.dataset.warned; refresh(); });
      cancel.addEventListener('click', () => { delete review.dataset.warned; review.hidden = true; refresh(); });
    });
  }

  const off = agent.on((event: LoopEvent) => {
    awake();
    if (event.type === 'text') {
      heard = true;
      if (!streaming) { streaming = make('p', 'pg-chat-msg'); streaming.dataset.from = 'agent'; add(streaming); }
      streaming.textContent += event.text;
      log.scrollTop = log.scrollHeight;
    } else if (event.type === 'tool') {
      streaming = null;
      // A change counts as unchecked from the moment it starts: its build check arrives before the call is reported done.
      if (event.state === 'running' && COMPILE_AFTER.has(event.name)) unchecked += 1;
      if (event.state === 'running') { const line = make('p', 'pg-chat-step', describeTool(event.name, event.input)); line.dataset.state = 'running'; steps.set(event.id, counted(add(line))); }
      else {
        const line = steps.get(event.id) ?? counted(add(make('p', 'pg-chat-step', event.name.replace(/^circ_/, '').replace(/_/g, ' '))));
        line.dataset.state = event.state;
        if (event.result) line.dataset.result = event.result;
        if (event.state !== 'done' && steps.has(event.id) && COMPILE_AFTER.has(event.name)) unchecked = Math.max(0, unchecked - 1);
        if (event.state !== 'done') line.textContent += event.state === 'declined' ? ' · you said no' : event.state === 'here' ? ` · ${USED_OPEN_PROJECT}` : event.state === 'not_run' ? ' · not run' : ` · failed${event.code ? ` (${event.code})` : ''}`;
      }
    } else if (event.type === 'check') {
      const said = describeCheck(event.check);
      const line = make('p', 'pg-chat-step', said.name);
      line.dataset.state = event.check.built ? 'done' : 'failed';
      if (said.result) line.dataset.result = said.result;
      counted(add(line));
      if (!event.check.unavailable) { lastCheck = { built: event.check.built, errors: event.check.errors }; unchecked = 0; }
    } else if (event.type === 'prompt_limit') {
      streaming = null;
      // With hand-over on the reader is not asked to do anything: the divider says what happened when the next chat opens.
      if (!agent.state().handover) note(`This chat has grown long: its last call read ${event.promptTokens.toLocaleString('en-US')} tokens, over the limit of ${event.limit.toLocaleString('en-US')}. It ends with this reply. Start a new chat to continue; the project keeps its changes.`, 'error');
    } else if (event.type === 'round') {
      streaming = null;
      rounds += 1;
      answered += 1;
      replies += 1;
      heard = false;
      if (event.costUsd === null) priced = false; else cost += event.costUsd;
    } else {
      streaming = null;
      // The note was written at the end of an answer: the new chat opens with the reader's next message.
      if (writing) { writing.textContent = HANDOVER_TEXT.ready; writing.dataset.handover = 'ready'; delete writing.dataset.transient; }
      retry.hidden = true;
      // The loop is still inside the turn while it says so. What the end means is drawn once the turn has let go.
      ended = event;
      setTimeout(settle, 0);
    }
    refresh();
  });

  /** Draw how the last turn ended. Called when the turn's promise settles, and once more from a timer for a turn the panel did not start. */
  function settle(): void {
    const event = ended;
    if (!event || agent.state().busy) return;
    ended = null;
    if (work) {
      const short = event.reason === 'stopped' || event.reason === 'error';
      work.node.dataset.work = short ? 'stopped' : 'worked';
      work.node.textContent = describeWork(short ? 'stopped' : 'worked', work.tools, (Date.now() - turnStarted) / 1000);
      work = null;
    }
    {
      if (event.reason === 'error') {
        const error = event.error ?? { code: 'INTERNAL_ERROR' as const, message: 'The agent service failed.', retryable: false };
        // Blocked before the model saw it: the message goes back to the reader, to send when the block lifts.
        const kept = isBlock(error.code) && answered === 0 && pending !== null && agent.withdraw();
        if (kept && pending) { pending.bubble.dataset.state = 'unsent'; if (input.value.trim() === '') input.value = pending.text; }
        // A limit the service named no time for: the account's own times, if the page has them.
        const known = agent.auth?.usage() ?? null;
        const timed = error.resetsAt === undefined && known && (error.code === 'DAILY_LIMIT' || error.code === 'MONTHLY_CEILING') ? { ...error, resetsAt: error.code === 'DAILY_LIMIT' ? known.today.resetsAt : known.month.resetsAt } : error;
        const state = describeError(timed, { kept, standing: standing(), now: Date.now(), first: replies === 0, output: heard });
        // With sign-in in force the card under the transcript says it, with the way back in.
        const signedOut = error.code === 'UNAUTHENTICATED' && agent.auth !== undefined && agent.auth.state().status === 'signed_in';
        // And an account on an earlier policy is shown the terms again, there too.
        const consentDue = error.code === 'CONSENT_REQUIRED' && agent.auth !== undefined && agent.auth.state().status === 'signed_in';
        const card = signedOut || consentDue ? null : showState(state, 'error');
        if (signedOut) agent.auth?.expire(); else if (consentDue) agent.auth?.needConsent();
        const requestId = requestIdOf(error);
        if (card && requestId) showRequestId(card, requestId);
        const report = card?.querySelector<HTMLElement>("[data-action='report']");
        if (report) report.dataset.href = reportUrl(error.code, requestId);
        if (state.action === 'retry') offerRetry('Retry', card);
        const seconds = error.code === 'RATE_LIMITED' ? retryWait(error) : null;
        if (kept && seconds !== null && seconds > 0) startWait(seconds);
      }
      else if (event.reason === 'stopped') { const state = describeStopped(standing()); showState(leaving ? { ...state, lines: [KEEPING_TEXT.leaving, ...state.lines] } : state, 'info'); leaving = false; }
      else if (event.reason === 'round_cap') showState(describeRoundCap(standing()), 'info');
      else if (event.reason === 'chat_full' && agent.state().handover) note(HANDOVER_TEXT.tooLarge, 'error');
      else if (END_NOTE[event.reason]) note(END_NOTE[event.reason]!);
    }
    refresh();
  }

  // One chat ends and the next begins in the same transcript: what was said stays readable above the line.
  const offHandover = agent.onHandover((event: HandoverEvent) => {
    streaming = null;
    awake();
    if (event.phase === 'writing') { writing ??= note(HANDOVER_TEXT.writing); writing.dataset.handover = 'writing'; writing.dataset.transient = ''; return; }
    writing?.remove();
    writing = null;
    const divider = make('div', 'pg-chat-divider', HANDOVER_TEXT.divider);
    divider.setAttribute('role', 'separator');
    divider.dataset.chat = String(event.chats);
    add(divider);
    note(describeHandover(event)).dataset.handover = event.note === null ? 'no-note' : 'note';
    // Development only: the note the new chat starts from, folded, for whoever is judging hand-overs.
    if (agent.state().showNotes && event.note !== null) {
      const folded = make('details', 'pg-chat-handnote');
      folded.append(make('summary', '', 'Hand-over note (development)'), make('pre', '', event.note));
      add(folded);
    }
    refresh();
  });

  agent.confirmWith((confirmation) => new Promise<boolean>((resolve) => {
    const said = describeConfirmation(confirmation);
    const allow = button(said.yes, 'pg-btn pg-btn-primary');
    const deny = button(said.no);
    allow.dataset.action = 'allow';
    deny.dataset.action = 'deny';
    const row = make('div', 'pg-chat-row');
    row.append(allow, deny);
    // The composer says the agent is waiting; the card keeps the words for a screen reader.
    ask.replaceChildren(make('strong', '', said.title), make('p', '', said.body), row, make('p', 'pg-chat-wait pg-chat-sr', said.waiting));
    input.placeholder = said.waiting;
    ask.dataset.kind = confirmation.kind;
    ask.hidden = false;
    const answer = (value: boolean) => { ask.hidden = true; ask.replaceChildren(); input.placeholder = PLACEHOLDER; resolve(value); };
    allow.addEventListener('click', () => answer(true));
    deny.addEventListener('click', () => answer(false));
    deny.focus();
  }));

  async function submit(said?: string): Promise<void> {
    const text = (said ?? input.value).trim();
    if (!text || agent.state().busy || wait > 0) return;
    if (said === undefined) input.value = '';
    retry.hidden = true;
    endWait();
    // A message that was blocked and is now sent again appears once.
    for (const unsent of log.querySelectorAll('.pg-chat-msg[data-state="unsent"]')) unsent.remove();
    for (const spent of log.querySelectorAll('[data-action="continue"]')) spent.remove();
    const mine = make('p', 'pg-chat-msg', text);
    mine.dataset.from = 'reader';
    add(mine);
    pending = { text, bubble: mine };
    work = null;
    turnStarted = Date.now();
    answered = 0;
    replies = 0;
    heard = false;
    unchecked = 0;
    lastCheck = null;
    // A service that is waking says nothing for a while: say so, until anything arrives.
    wakeTimer = setTimeout(() => { wakeTimer = null; waking = add(make('div', 'pg-chat-note pg-chat-state')); waking.dataset.state = 'cold_start'; waking.dataset.transient = ''; waking.append(make('strong', '', COLD_START.title), make('span', '', COLD_START.line)); }, COLD_START.afterMs);
    const running = agent.send(text);
    refresh();
    try { await running; } catch (error) { awake(); note(error instanceof Error ? error.message : 'The message could not be sent.', 'error'); }
    settle();
    refresh();
  }
  send.addEventListener('click', () => { void submit(); });
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void submit(); } });
  stop.addEventListener('click', () => { agent.stop(); if (!ask.hidden) { ask.querySelector<HTMLButtonElement>('[data-action="deny"]')?.click(); } });
  retry.addEventListener('click', () => { retry.hidden = true; answered = 0; heard = false; work = null; turnStarted = Date.now(); const running = agent.retry(); refresh(); void running.catch(() => undefined).then(() => { settle(); refresh(); }); });
  fresh.addEventListener('click', () => { log.replaceChildren(); agent.newChat(); awake(); endWait(); pending = null; work = null; steps.clear(); streaming = null; writing = null; cost = 0; rounds = 0; priced = true; retry.hidden = true; refresh(); });
  // The reader's own edits change what the review card must say; look again when they return to the panel.
  // ---- the chat of one project put away, and another brought out ----
  const reset = () => { awake(); endWait(); ended = null; pending = null; work = null; leaving = false; steps.clear(); streaming = null; writing = null; answered = 0; replies = 0; heard = false; unchecked = 0; lastCheck = null; retry.hidden = true; ask.hidden = true; leave.hidden = true; leave.replaceChildren(); };
  agent.attachPanel({
    take: () => { settle(); return { transcript: toNodes(log), meta: { rounds, cost, priced } }; },
    show: (view: PanelView) => {
      reset();
      log.replaceChildren(...fromNodes(doc, view.transcript));
      // Steps a reload cut short are not still going.
      for (const left of log.querySelectorAll<HTMLElement>('.pg-chat-work[data-work="working"]')) { left.dataset.work = 'stopped'; left.textContent = (left.textContent ?? '').replace(/^Working/, 'Stopped'); }
      ({ rounds, cost, priced } = view.meta);
      if (view.trimmed) { const first = make('p', 'pg-chat-note', KEEPING_TEXT.trimmed); first.dataset.transient = ''; log.prepend(first); }
      if (view.checkpointDropped) note(KEEPING_TEXT.checkpointDropped);
      if (view.notKept) { const lost = note(KEEPING_TEXT.notKept, 'error'); lost.dataset.keeping = 'not-kept'; lost.dataset.transient = ''; }
      if (view.interrupted) { replies = 1; offerRetry('Retry', showState(KEEPING_TEXT.interrupted, 'error')); }
      log.scrollTop = log.scrollHeight;
      refresh();
    },
    earlier: (transcript) => {
      const divider = make('div', 'pg-chat-divider', KEEPING_TEXT.joined);
      divider.setAttribute('role', 'separator');
      divider.dataset.joined = '';
      log.prepend(...fromNodes(doc, transcript), divider);
    },
    askSwitch: (name) => new Promise<boolean>((resolve) => {
      const go = button('Stop and switch');
      const stay = button('Stay', 'pg-btn pg-btn-primary');
      go.dataset.action = 'stop-and-switch';
      stay.dataset.action = 'stay';
      const row = make('div', 'pg-chat-row');
      row.append(stay, go);
      leave.replaceChildren(make('p', '', describeLeaving(name)), row);
      leave.hidden = false;
      const answer = (value: boolean) => { leave.hidden = true; leave.replaceChildren(); leaving = value; resolve(value); };
      go.addEventListener('click', () => answer(true));
      stay.addEventListener('click', () => answer(false));
      stay.focus();
    }),
  });
  const offChange = agent.onChange(() => refresh());
  // What the card lists may have changed by the agent's doing: draw it again.
  const offCheckpoint = agent.onCheckpoint?.(() => { if (review.dataset.warned !== 'true') { shown = ''; refresh(); } });
  const onFocus = () => refresh();
  block.addEventListener('focusin', onFocus);
  block.addEventListener('pointerenter', onFocus);
  refresh();

  return { destroy: () => { off(); offHandover(); offChange(); offCheckpoint?.(); awake(); endWait(); watcher.disconnect(); follow?.disconnect(); fresh.remove(); account?.destroy(); block.remove(); } };
}
