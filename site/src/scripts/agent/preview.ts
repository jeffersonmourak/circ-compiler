// The preview gate: in a build made with CIRC_AGENT_PREVIEW, the page loads
// the agent only in a browser that holds the preview key.
//
// It keeps the agent out of sight before launch. It is not security: the key
// is one word in this browser's storage, anyone who reads this file can set
// it, and the address of the service is in the page either way. What protects
// the service is the service itself: the sign-in, the daily and monthly
// limits, and the suspension of an account.
//
// The key is kept in localStorage, so it survives a reload and the trip to a
// sign-in provider and back.

export const PREVIEW_KEY = 'circ.agent.preview';
export const PREVIEW_PARAM = 'agent-preview';

type KeyStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Whether this browser previews the agent, after obeying `?agent-preview=on`
 *  or `=off` in `href`. `href` in the answer is the address without the
 *  parameter when it was obeyed, for the caller to put in the address bar, and
 *  null when there was nothing to remove. Any other value of the parameter is
 *  left alone. A browser with no storage previews for the one load that asks. */
export function readPreview(href: string, storage: KeyStore | null): { on: boolean; href: string | null } {
  const url = new URL(href);
  const asked = url.searchParams.get(PREVIEW_PARAM);
  const held = (): boolean => { try { return storage?.getItem(PREVIEW_KEY) === 'on'; } catch { return false; } };
  if (asked !== 'on' && asked !== 'off') return { on: held(), href: null };
  try { if (asked === 'on') storage?.setItem(PREVIEW_KEY, 'on'); else storage?.removeItem(PREVIEW_KEY); } catch { /* A browser that refuses storage: the answer below still holds for this load. */ }
  url.searchParams.delete(PREVIEW_PARAM);
  return { on: asked === 'on', href: url.href };
}
