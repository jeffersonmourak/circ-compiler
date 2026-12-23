// The share codec: a circ source in and out of a URL fragment.
//
// Two keys, not a version byte. `#src=` carries deflate-raw plus base64url;
// `#src0=` carries plain base64url, for a browser with no `CompressionStream`.
// A reader who pastes either one gets their circuit back.
//
// A project that keeps memory images adds a second pair, `&img=` and `&img0=`,
// encoded the same two ways: a JSON object of file name → declaration → hex
// bytes. The source and the images share the one cap.
//
// A link may also say which panels its sharer had open, in a third key that is
// plain text: `&ui=live,data,dec,clock,pin:clock,hz:200`. It counts toward the cap
// with the rest. A link without it opens as a link always has.
//
// A project whose modules wear chip faces adds a fourth key, also plain text:
// `&face=digit.circ:seven-segment;count.circ:number,value~q`. The text is
// written and read by `module-faces.ts`; here it is carried and counted. A
// link with no faces has no such key and is the link it always was.
//
// The codec is injected rather than reached for, so a test can exercise both
// paths: `CompressionStream` is undefined under bun, and a test supplies a
// `node:zlib` codec instead. Nothing here throws — every failure is a value,
// because a malformed fragment is a thing a stranger can hand you, not a bug.
//
// No DOM, no `location`, no storage.

/** Characters of payload: source, images, panels and faces together. Past
 *  this the Share button offers the raw source, and a link that arrives
 *  longer is refused. */
export const SHARE_CAP = 16384;

/** The most source a link may inflate to, in UTF-8 bytes: what the store
 *  keeps for one project (`MAX_SOURCE_BYTES`; a test holds the two equal).
 *  Inflation stops here, so a small link cannot unpack into a large one. */
export const SHARE_SOURCE_BYTES = 32 * 1024;

/** The same for a link's memory images, which are larger by nature: hex
 *  text of every kept cell. */
export const SHARE_IMAGE_BYTES = 4 * 1024 * 1024;

export type ShareKey = 'src' | 'src0';
export type ImageKey = 'img' | 'img0';

/** file name → declaration → canonical hex bytes. */
export type ShareImages = Record<string, Record<string, string>>;

/** What a sharer had open. Every field is optional, and an absent one says
 *  nothing: a link opens panels and never closes one. */
export interface ShareUi {
  view?: ShareView;
  data?: boolean;
  /** The Data panel's value base. */
  base?: ShareBase;
  clock?: boolean;
  /** The Clock panel's pin, by name. */
  pin?: string;
  /** The Clock panel's frequency, in hertz. */
  hz?: number;
  /** The console and memory drawer. */
  drawer?: boolean;
  /**
   * The engine the sharer's session ran on. Unlike the rest, it is not a
   * setting the link changes: it applies to the project the link opens and
   * leaves the reader's stored engine alone.
   */
  engine?: ShareEngine;
}
export type ShareEngine = 'event' | 'compiled';
export type ShareView = 'schematic' | 'live' | 'truth';
export type ShareBase = 'hex' | 'binary' | 'decimal';
/** The tokens are the labels on the panel's own buttons. */
const BASE_TOKENS: Record<ShareBase, string> = { hex: 'hex', binary: 'bin', decimal: 'dec' };
const SHARE_VIEWS: readonly ShareView[] = ['schematic', 'live', 'truth'];
/** The Clock panel's widest range (`scripts/clock.ts`, the compiled engine's);
 *  a frequency outside it was not written by a Share button. The panel clamps
 *  what it is given to the engine in use. */
const UI_MIN_HZ = 0.1;
const UI_MAX_HZ = 100_000;
const PIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HZ_TEXT = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const validHz = (hz: unknown): hz is number => typeof hz === 'number' && Number.isFinite(hz) && hz >= UI_MIN_HZ && hz <= UI_MAX_HZ;

/**
 * The `ui` value for a set of open panels, or `''` for a link that needs
 * none: nothing open on the Live tab is the page as it first loads, and such a
 * link stays the link it always was. A pin or a frequency that could not be
 * read back is left out.
 */
export function encodeShareUi(ui: ShareUi | undefined): string {
  if (!ui) return '';
  const tokens: string[] = [];
  if (ui.data) tokens.push('data');
  if (ui.base !== undefined && BASE_TOKENS[ui.base] !== undefined) tokens.push(BASE_TOKENS[ui.base]);
  if (ui.clock) tokens.push('clock');
  if (ui.pin !== undefined && PIN_NAME.test(ui.pin)) tokens.push(`pin:${ui.pin}`);
  if (validHz(ui.hz)) tokens.push(`hz:${ui.hz}`);
  if (ui.drawer) tokens.push('drawer');
  // The event engine is every reader's default, and a link says nothing of it.
  if (ui.engine === 'compiled') tokens.push('compiled');
  const view = ui.view !== undefined && SHARE_VIEWS.includes(ui.view) ? ui.view : null;
  if (tokens.length === 0 && (view === null || view === 'live')) return '';
  return (view ? [view, ...tokens] : tokens).join(',');
}

/**
 * The panels a `ui` value names. A token that is unknown or malformed is
 * dropped on its own and the rest still applies, so the worst a stranger's
 * value can do is nothing. Never throws.
 */
export function decodeShareUi(value: string | undefined): ShareUi {
  const ui: ShareUi = {};
  if (!value) return ui;
  let text = value;
  try {
    text = decodeURIComponent(value);
  } catch {
    // A stray `%` is not worth losing the well-formed tokens for.
  }
  for (const token of text.split(',')) {
    if ((SHARE_VIEWS as readonly string[]).includes(token)) ui.view = token as ShareView;
    else if (token === 'data') ui.data = true;
    else if (token === 'hex') ui.base = 'hex';
    else if (token === 'bin') ui.base = 'binary';
    else if (token === 'dec') ui.base = 'decimal';
    else if (token === 'clock') ui.clock = true;
    else if (token === 'drawer') ui.drawer = true;
    else if (token === 'compiled' || token === 'event') ui.engine = token;
    else if (token.startsWith('pin:')) {
      const name = token.slice(4);
      if (PIN_NAME.test(name)) ui.pin = name;
    } else if (token.startsWith('hz:')) {
      const text = token.slice(3);
      const hz = HZ_TEXT.test(text) ? Number(text) : NaN;
      if (validHz(hz)) ui.hz = hz;
    }
  }
  return ui;
}

const HEX_BYTES = /^(?:[0-9a-f]{2})*$/;

/** Drop the files and declarations with nothing in them, and sort, so one
 *  project always makes one link. */
function tidyImages(images: ShareImages | undefined): ShareImages | null {
  if (!images) return null;
  const out: ShareImages = {};
  for (const file of Object.keys(images).sort()) {
    const kept = Object.entries(images[file]).filter(([, hex]) => hex.length > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (kept.length > 0) out[file] = Object.fromEntries(kept);
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface DeflateCodec {
  deflateRaw(bytes: Uint8Array<ArrayBufferLike>): Promise<Uint8Array>;
  /** With `limit`, a codec may stop once it has produced more than `limit`
   *  bytes and answer with what it has: the caller refuses anything longer
   *  than the limit, so the rest is never needed. A codec that ignores the
   *  limit is still correct; it only does more work. */
  inflateRaw(bytes: Uint8Array<ArrayBufferLike>, limit?: number): Promise<Uint8Array>;
}

async function throughStream(
  bytes: Uint8Array<ArrayBufferLike>,
  stream: ReadableWritablePair<Uint8Array, Uint8Array>,
  limit = Infinity,
): Promise<Uint8Array> {
  const source = new Blob([bytes as BlobPart]).stream() as unknown as ReadableStream<Uint8Array>;
  const reader = source.pipeThrough(stream).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
    if (total > limit) {
      // Enough to know it is too much; the rest is not inflated.
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

/** A codec over `CompressionStream('deflate-raw')`, or null where the global is
 *  absent or the format is unsupported (older Safari and Firefox, and bun). */
export function webStreamsCodec(): DeflateCodec | null {
  const CS = (globalThis as { CompressionStream?: new (f: string) => ReadableWritablePair<Uint8Array, Uint8Array> })
    .CompressionStream;
  const DS = (globalThis as { DecompressionStream?: new (f: string) => ReadableWritablePair<Uint8Array, Uint8Array> })
    .DecompressionStream;
  if (!CS || !DS) return null;
  try {
    // Constructing is the only way to know the format is supported.
    void new CS('deflate-raw');
  } catch {
    return null;
  }
  return {
    deflateRaw: (bytes) => throughStream(bytes, new CS('deflate-raw')),
    inflateRaw: (bytes, limit) => throughStream(bytes, new DS('deflate-raw'), limit),
  };
}

const B64_URL = /^[A-Za-z0-9_-]*$/;

/** URL-safe base64 with no padding. Chunked, because spreading a large array
 *  into `String.fromCharCode` overflows the argument limit. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Null on anything outside the URL-safe alphabet, or on a length that cannot
 *  be a base64 body. Never throws. */
export function fromBase64Url(s: string): Uint8Array | null {
  if (!B64_URL.test(s)) return null;
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export type EncodeResult =
  | { ok: true; key: ShareKey; payload: string; fragment: string; chars: number; imageChars: number; uiChars: number; faceChars: number; entryChars: number }
  | { ok: false; reason: 'too-large'; key: ShareKey; chars: number; cap: number };

export type ImageDecodeResult =
  | { ok: true; images: ShareImages }
  | { ok: false; reason: Exclude<DecodeReason, 'unknown-key'> | 'bad-json' | 'too-large' };

export type DecodeReason = 'no-key' | 'unknown-key' | 'bad-base64' | 'bad-deflate' | 'bad-utf8' | 'no-codec';

/** A link refused for its size: `link` when the fragment's payload is longer
 *  than the cap (`size` in characters), `source` when what it unpacks to is
 *  more than a project may hold (`limit` in bytes; inflation stopped there,
 *  so the full size is not known). */
export type TooLarge =
  | { ok: false; reason: 'too-large'; what: 'link'; size: number; limit: number }
  | { ok: false; reason: 'too-large'; what: 'source'; limit: number };

export type DecodeResult =
  | { ok: true; key: ShareKey; source: string }
  | { ok: false; reason: DecodeReason }
  | TooLarge;

export interface DecodeLimits {
  /** Characters of payload the link may carry. Default `SHARE_CAP`. */
  cap?: number;
  /** UTF-8 bytes the source may unpack to. Default `SHARE_SOURCE_BYTES`. */
  sourceBytes?: number;
}

/** The sentence a reader is shown for a link refused for its size. */
export function tooLargeMessage(refusal: TooLarge): string {
  const n = (v: number) => v.toLocaleString('en-US');
  return refusal.what === 'link'
    ? `This share link is too large to open: it is ${n(refusal.size)} characters, and the limit is ${n(refusal.limit)}.`
    : `This share link is too large to open: its circuit is more than ${n(refusal.limit / 1024)} KiB of source.`;
}

/** Text to a payload: deflated when a codec is there and works, plain otherwise. */
async function pack(text: string, codec?: DeflateCodec | null): Promise<{ deflated: boolean; payload: string }> {
  const utf8 = new TextEncoder().encode(text);
  // Widened on purpose: a codec may hand back a view over any buffer kind, and
  // the encoder's own output is narrower than that.
  let bytes: Uint8Array<ArrayBufferLike> = utf8;
  let deflated = false;
  if (codec) {
    try {
      bytes = await codec.deflateRaw(utf8);
      deflated = true;
    } catch {
      // A codec that fails at runtime is the same as not having one.
      bytes = utf8;
    }
  }
  return { deflated, payload: toBase64Url(bytes) };
}

/**
 * `images` are the project's kept memory images, by file name. They ride in a
 * second key, and `ui` is the sharer's open panels, in a third. `faces` is the
 * project's chip faces, already as text (`encodeShareFaces`), in a fourth.
 * `entry` is the file the sharer had selected as the compilation entry, in a
 * fifth; a caller leaves it out when that is the last file, which is what a
 * link without the key opens on. `chars` counts all five, because the cap is
 * on the link.
 */
/** A file name as the marker format allows it (`utils/split-files.ts`), so the
 *  key needs no escaping. */
const ENTRY_NAME = /^[\w.-]+\.circ$/;

export async function encodeShare(
  source: string,
  codec?: DeflateCodec | null,
  cap: number = SHARE_CAP,
  images?: ShareImages,
  ui?: ShareUi,
  faces: string = '',
  entry?: string,
): Promise<EncodeResult> {
  const src = await pack(source, codec);
  const key: ShareKey = src.deflated ? 'src' : 'src0';
  const tidy = tidyImages(images);
  const img = tidy ? await pack(JSON.stringify(tidy), codec) : null;
  const imageChars = img ? img.payload.length : 0;
  const panels = encodeShareUi(ui);
  const file = entry !== undefined && ENTRY_NAME.test(entry) ? entry : '';
  const chars = src.payload.length + imageChars + panels.length + faces.length + file.length;
  if (chars > cap) return { ok: false, reason: 'too-large', key, chars, cap };
  const tail = (img ? `&${img.deflated ? 'img' : 'img0'}=${img.payload}` : '') + (panels ? `&ui=${panels}` : '') + (faces ? `&face=${faces}` : '') + (file ? `&entry=${file}` : '');
  return { ok: true, key, payload: src.payload, fragment: `#${key}=${src.payload}${tail}`, chars, imageChars, uiChars: panels.length, faceChars: faces.length, entryChars: file.length };
}

/**
 * Every key the fragment carries — `#src=` beats `#src0=` inside `src`, and a
 * `#pick=` alongside either is kept rather than discarded.
 *
 * That is deliberate: a failed decode must be able to fall through to the pick
 * in the same fragment, which a three-way union could not express because it
 * would have thrown the lower-precedence key away before the decode was even
 * attempted. The precedence lives in `resolveInitial`, not here.
 */
export interface HashIntent {
  src?: { key: ShareKey; payload: string };
  /** The kept memory images; `#img=` beats `#img0=`, as with `src`. */
  img?: { key: ImageKey; payload: string };
  pick?: string;
  /** The sharer's open panels, as written; `decodeShareUi` reads it. */
  ui?: string;
  /** The project's chip faces, as written; `decodeShareFaces` reads it. */
  face?: string;
  /** The sharer's entry file. Absent in a link made before the key existed,
   *  and in one whose entry is the last file: both open on the last file. */
  entry?: string;
  /** Present but unrecognised; still owed a fall-through note. */
  unknown?: readonly string[];
}

export function readHash(hash: string): HashIntent {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  if (body === '') return {};
  const intent: HashIntent = {};
  const unknown: string[] = [];
  let src0: string | null = null;
  let img0: string | null = null;

  for (const part of body.split('&')) {
    if (part === '') continue;
    const eq = part.indexOf('=');
    const name = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? '' : part.slice(eq + 1);
    if (name === 'src') intent.src = { key: 'src', payload: value };
    else if (name === 'src0') src0 = value;
    else if (name === 'img') intent.img = { key: 'img', payload: value };
    else if (name === 'img0') img0 = value;
    else if (name === 'pick') intent.pick = decodeURIComponent(value);
    else if (name === 'ui') intent.ui = value;
    else if (name === 'face') intent.face = value;
    else if (name === 'entry') { if (ENTRY_NAME.test(value)) intent.entry = value; }
    else unknown.push(name);
  }
  // `#src=` wins; `#src0=` only fills in when it is absent.
  if (!intent.src && src0 !== null) intent.src = { key: 'src0', payload: src0 };
  if (!intent.img && img0 !== null) intent.img = { key: 'img0', payload: img0 };
  if (unknown.length > 0) intent.unknown = unknown;
  return intent;
}

/** What a fragment counts toward the cap: the sum `encodeShare` checks. */
export function shareChars(intent: HashIntent): number {
  return (intent.src?.payload.length ?? 0) + (intent.img?.payload.length ?? 0) + (intent.ui?.length ?? 0) + (intent.face?.length ?? 0) + (intent.entry?.length ?? 0);
}

export async function decodeShare(hash: string, codec?: DeflateCodec | null, limits: DecodeLimits = {}): Promise<DecodeResult> {
  const intent = readHash(hash);
  if (!intent.src) {
    // A fragment carrying something, just not a share key.
    if (intent.unknown && intent.unknown.length > 0) return { ok: false, reason: 'unknown-key' };
    return { ok: false, reason: 'no-key' };
  }
  // The length is checked before a byte is decoded.
  const cap = limits.cap ?? SHARE_CAP;
  const size = shareChars(intent);
  if (size > cap) return { ok: false, reason: 'too-large', what: 'link', size, limit: cap };
  const { key, payload } = intent.src;
  const limit = limits.sourceBytes ?? SHARE_SOURCE_BYTES;
  const text = await unpack(payload, key === 'src', codec, limit);
  if (text.ok) return { ok: true, key, source: text.text };
  return text.reason === 'too-large' ? { ok: false, reason: 'too-large', what: 'source', limit } : { ok: false, reason: text.reason };
}

async function unpack(
  payload: string,
  deflated: boolean,
  codec: DeflateCodec | null | undefined,
  limit: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'bad-base64' | 'bad-deflate' | 'bad-utf8' | 'no-codec' | 'too-large' }> {
  const bytes = fromBase64Url(payload);
  if (!bytes) return { ok: false, reason: 'bad-base64' };

  let utf8 = bytes;
  if (deflated) {
    if (!codec) return { ok: false, reason: 'no-codec' };
    try {
      utf8 = await codec.inflateRaw(bytes, limit);
    } catch {
      return { ok: false, reason: 'bad-deflate' };
    }
  }
  if (utf8.length > limit) return { ok: false, reason: 'too-large' };
  try {
    // `fatal` is what turns invalid UTF-8 into a value instead of U+FFFD soup.
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(utf8) };
  } catch {
    return { ok: false, reason: 'bad-utf8' };
  }
}

/**
 * The kept memory images a fragment carries. `no-key` is the ordinary case of
 * a link with none. Anything that is not an object of objects of hex-byte
 * strings is `bad-json`: a stranger wrote it, and nothing of it is used.
 */
export async function decodeShareImages(hash: string, codec?: DeflateCodec | null): Promise<ImageDecodeResult> {
  const { img } = readHash(hash);
  if (!img) return { ok: false, reason: 'no-key' };
  const text = await unpack(img.payload, img.key === 'img', codec, SHARE_IMAGE_BYTES);
  if (!text.ok) return text;
  let raw: unknown;
  try {
    raw = JSON.parse(text.text);
  } catch {
    return { ok: false, reason: 'bad-json' };
  }
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(raw)) return { ok: false, reason: 'bad-json' };
  const images: ShareImages = {};
  for (const [file, decls] of Object.entries(raw)) {
    if (!isObject(decls)) return { ok: false, reason: 'bad-json' };
    images[file] = {};
    for (const [name, hex] of Object.entries(decls)) {
      if (typeof hex !== 'string' || !HEX_BYTES.test(hex)) return { ok: false, reason: 'bad-json' };
      images[file][name] = hex;
    }
  }
  return { ok: true, images };
}

/** `href` with its fragment replaced; path and query are preserved. */
export function shareUrl(href: string, fragment: string): string {
  try {
    const u = new URL(href);
    u.hash = fragment;
    return u.toString();
  } catch {
    return href;
  }
}
