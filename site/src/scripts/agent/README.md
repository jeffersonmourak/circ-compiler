# The embedded agent, page side

A private prototype: a chat panel in the playground whose assistant works on
the open project through the page's own agent tools. It is off in every build
(`site/test/agent-off-in-production.test.ts` holds that) and exists only in a
dev page started with the address of a turn service.

This directory is the page side: the loop (`loop.ts`), the chats of one page
and the hand-over between them (`session.ts`, `handover.ts`), the panel
(`panel.ts`), Keep and Revert (`checkpoint.ts`), the confirmations
(`confirm.ts`), the tools the model is given (`model-tools.ts`), and the wire
shape of one turn (`turn-protocol.ts`).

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

## What the two repositories share

This repository owns the wire shape of a turn, the agent API version and the
tool definitions; circ-services keeps copies. `site/test/agent-wire-shape.test.ts`
fails when any of them changes, and says what to do: raise `AGENT_API_VERSION`
when the change is not compatible, renew the hash, and run `bun run sync` in
circ-services.
