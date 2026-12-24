# The embedded agent, page side

A private prototype: a chat panel in the playground whose assistant works on
the open project through the page's own agent tools. It is off in every build
(`site/test/agent-off-in-production.test.ts` holds that) and exists only in a
dev page started with the address of a turn service.

This directory is the page side: the loop (`loop.ts`), the chats of one page
and the hand-over between them (`session.ts`, `handover.ts`), the panel
(`panel.ts`), Keep and Revert (`checkpoint.ts`), the confirmations
(`confirm.ts`), the tools the model is given (`model-tools.ts`), the wire
shape of one turn (`turn-protocol.ts`), and the account as the page and the
service spell it (`account-protocol.ts`).

The service side is not in this repository. The process that holds the model
key, the system prompt and the eval harness live in
`github.com/jeffersonmourak/circ-services`, which is private.

## Running it

Clone circ-services beside circ-compiler and start its local turn service:

```bash
cd ../circ-services
bun install
bun run serve          # http://127.0.0.1:8787; its README says how it finds a key
```

Then start this site's dev server with the address:

```bash
cd site
CIRC_AGENT_URL=http://127.0.0.1:8787 bun run dev
```

Without `CIRC_AGENT_URL`, or in any `astro build`, the page has no agent.

When the agent work is in a git worktree and not in `../circ-compiler`, tell
circ-services where it is: `export CIRC_COMPILER_DIR=<the worktree>`.

## Seeing a blocked or connection state

The words of each state are in `states.ts`. To see one in the panel, make the
next call fail from the browser console; no service is needed for it:

```js
__circAgent.failNext('DAILY_LIMIT', { resetsAt: '2027-01-01T00:00:00Z' })
__circAgent.failNext('RATE_LIMITED', { retryAfterSeconds: 18 })
__circAgent.failNext('STREAM_DROPPED', { after: 'text' })   // after some text has streamed
__circAgent.delayNext(4000)                                 // a service that is waking
```

Then send a message. Any code of `TurnErrorCode` may be given.

## Where a chat is kept

A chat belongs to the project it is about. Its transcript, its current
conversation and its open checkpoint are stored under the project's id in an
IndexedDB database of their own, `circ-agent-chats` (`chat-store.ts`), never in
the project store. All chats together stay under 2 MiB; `fit` in that file says
what is dropped first. The checkpoint covers its own project and what the
agent's tool calls touched, so Revert never reaches the reader's other
projects (`checkpoint.ts`).

One tab owns a project's chat at a time, by a browser lock named for the
project (`tab-lock.ts`). A second tab on the same project shows the chat
read-only until the first lets go.

`__circAgent.configure({ persist: false })` keeps chats in memory only; the eval
harness sets it so no run reads another's chat. `configure({ showNotes: true })`
shows each hand-over note, folded, under its divider.

## What the two repositories share

This repository owns the wire shape of a turn, the agent API version and the
tool definitions; circ-services keeps copies. `site/test/agent-wire-shape.test.ts`
fails when any of them changes, and says what to do: raise `AGENT_API_VERSION`
when the change is not compatible, renew the hash, and run `bun run sync` in
circ-services.

## Sign-in (a stand-in)

The service has no sign-in yet, so the panel's sign-in, consent, account and
session-ended screens run against a stand-in (`auth.ts`): it talks to no
server, proves nothing about anyone and sends nothing with a turn. It is off
until asked for, and the panel then behaves as it does without it.

```js
__circAgent.auth.enable()        // sign-in in force: the composer waits for it
__circAgent.auth.failNext()      // the next "Continue with…" fails
__circAgent.failNext('UNAUTHENTICATED')   // the next turn ends the session
__circAgent.auth.reset()         // a first visit again, the agreement forgotten
__circAgent.auth.enable(false)   // off
```

`account.ts` draws the screens from the `Auth` interface alone. A real
sign-in replaces `createStandInAuth` and keeps that interface; how a session
is carried on `POST /v1/agent/turn` is still to be decided with the service.
