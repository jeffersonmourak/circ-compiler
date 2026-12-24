/// <reference path="../.astro/types.d.ts" />

/** True in a build made for the hosted agent (CIRC_AGENT_API; see
 *  src/utils/agent-flag.mjs). A constant set in astro.config.mjs, so that a
 *  build without it drops the agent's code. */
declare const __CIRC_AGENT_HOSTED__: boolean;
