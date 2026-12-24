// The build flag for the hosted agent.
//
// The embedded agent is in a build only when CIRC_AGENT_API names the origin
// of the hosted service at build time. Without it, which is how every build
// is made unless someone sets it on purpose, nothing of the agent is in the
// site. With it, the page loads the agent and sends its turns to that origin
// with the reader's session cookie.
//
// It is read in two places, which must agree: `astro.config.mjs` turns it
// into the constant `__CIRC_AGENT_HOSTED__`, so that a build without it drops
// the agent's code; `Playground.astro` writes the origin into the page.
//
// A second flag, CIRC_AGENT_PREVIEW, puts the preview gate in such a build:
// set to 1, the page loads the agent only in a browser that holds the preview
// key (src/scripts/agent/preview.ts). Unset, the agent loads for everyone. It
// becomes the constant `__CIRC_AGENT_PREVIEW__` and the page's
// `data-agent-preview`. The gate hides the agent; it does not protect the
// service, whose own limits do that.

/** The origin CIRC_AGENT_API names, or null when it is unset or empty. Throws
 *  on anything that is not an origin over https (or http on this machine):
 *  a build with a wrong address should fail, not ship. */
export function agentApiOrigin(value) {
  const raw = (value ?? '').trim();
  if (raw === '') return null;
  let url;
  try { url = new URL(raw); } catch { throw new Error(`CIRC_AGENT_API must be an origin such as https://api.circ-lang.org; it is ${JSON.stringify(raw)}.`); }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error(`CIRC_AGENT_API must be over https (http only on this machine); it is ${JSON.stringify(raw)}.`);
  if (url.origin !== raw.replace(/\/+$/, '')) throw new Error(`CIRC_AGENT_API must be an origin alone, with no path, query or sign-in; it is ${JSON.stringify(raw)}.`);
  return url.origin;
}

/** Whether CIRC_AGENT_PREVIEW asks for the preview gate: true for `1`, false
 *  when it is unset or empty. Throws on any other value: a mistyped value
 *  must not quietly show the agent to everyone. */
export function agentPreviewGate(value) {
  const raw = (value ?? '').trim();
  if (raw === '') return false;
  if (raw !== '1') throw new Error(`CIRC_AGENT_PREVIEW must be 1 or unset; it is ${JSON.stringify(raw)}.`);
  return true;
}
