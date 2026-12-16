// The Clock panel's arithmetic: which pin a clock may drive, how a frequency
// is read and written, and how many edges are due on a given animation frame.
// Nothing here touches a session or the DOM, so `bun test` drives all of it;
// the island owns the loop and the drive (`SimSession.clock`).

export const MIN_HZ = 0.1;
export const MAX_HZ = 10_000;
/** The compiled engine settles a cycle in a tenth of the time, so its clock
 *  may be set higher. The event engine keeps `MAX_HZ`. */
export const COMPILED_MAX_HZ = 100_000;
/** The highest setting the Clock panel offers on an engine. */
export const maxHzFor = (engine: 'event' | 'compiled'): number => (engine === 'compiled' ? COMPILED_MAX_HZ : MAX_HZ);
export const DEFAULT_HZ = 1;

/** A frame that arrives later than this is a tab that was hidden, not a
 *  backlog to work off: the clock resumes instead of catching up. */
export const MAX_GAP_MS = 250;

export const clampHz = (hz: number, max: number = MAX_HZ): number => Math.min(max, Math.max(MIN_HZ, hz));

/** `2`, `0.5`, `2.5 Hz`, `1k`, `1.5 kHz`. Null when it is not a frequency. */
export function parseHz(text: string, max: number = MAX_HZ): number | null {
  const match = text.trim().toLowerCase().match(/^(\d+(?:\.\d+)?|\.\d+)\s*(k)?(?:hz)?$/);
  if (!match) return null;
  const hz = Number(match[1]) * (match[2] ? 1000 : 1);
  return Number.isFinite(hz) && hz > 0 ? clampHz(hz, max) : null;
}

/** The shortest honest spelling: `0.5`, `12`, `2.5k`. No unit. */
export function formatHz(hz: number): string {
  const trim = (n: number, digits: number) => String(Number(n.toFixed(digits)));
  if (hz >= 1000) return `${trim(hz / 1000, 2)}k`;
  if (hz >= 100) return trim(hz, 0);
  if (hz >= 10) return trim(hz, 1);
  return trim(hz, 2);
}

// The slider is logarithmic: a clock is tuned by ratio, not by difference.
export const SLIDER_STEPS = 1000;
const span = (max: number): number => Math.log(max / MIN_HZ);

export function sliderToHz(position: number, max: number = MAX_HZ): number {
  const t = Math.min(1, Math.max(0, position / SLIDER_STEPS));
  return clampHz(Number((MIN_HZ * Math.exp(t * span(max))).toPrecision(3)), max);
}

export function hzToSlider(hz: number, max: number = MAX_HZ): number {
  return Math.round((Math.log(clampHz(hz, max) / MIN_HZ) / span(max)) * SLIDER_STEPS);
}

export interface ClockPin {
  name: string;
  kind: 'in' | 'out';
  width: number;
}

/** The pins a clock can drive: one-bit root inputs, in declaration order. */
export function clockable<P extends ClockPin>(pins: readonly P[]): P[] {
  return pins.filter((pin) => pin.kind === 'in' && pin.width === 1);
}

/** The pin the panel offers first: one named for a clock, else the first. */
export function pickClockPin(pins: readonly ClockPin[]): string | null {
  const candidates = clockable(pins);
  const named = candidates.find((pin) => /(^|_)(clk|clock|ck)(_|$|\d)|^(clk|clock)/i.test(pin.name));
  return (named ?? candidates[0])?.name ?? null;
}

/** The level that follows `current` (0, 1, or 2 for unknown). A pin that is
 *  not at 0 goes low first, because the first rising edge a `ram` or a
 *  flip-flop can see needs a defined low before it. */
export const nextLevel = (current: number): 0 | 1 => (current === 0 ? 1 : 0);

/**
 * How many edges are due. Two edges make one cycle, so a clock at `hz` owes
 * `2 * hz` edges a second; the fraction of an edge left over carries to the
 * next frame, which keeps a slow clock exact and a fast one from drifting.
 */
export class ClockPacer {
  private carry = 0;
  private last: number | null = null;

  /** `max` is the engine's ceiling; `setHz` clamps to it. */
  constructor(private hz: number, private readonly max: number = MAX_HZ) {}

  get frequency(): number { return this.hz; }

  /** Takes effect from the next frame; the fraction already owed is kept. */
  setHz(hz: number): void { this.hz = clampHz(hz, this.max); }

  /** Whole edges due at `nowMs`. The first call only starts the timer. */
  due(nowMs: number): number {
    if (this.last === null) {
      this.last = nowMs;
      return 0;
    }
    const elapsed = Math.min(MAX_GAP_MS, Math.max(0, nowMs - this.last));
    this.last = nowMs;
    this.carry += (elapsed * 2 * this.hz) / 1000;
    const edges = Math.floor(this.carry);
    this.carry -= edges;
    return edges;
  }
}

/** How long the meter looks back when edges are frequent. */
const METER_WINDOW_MS = 1000;
/** The fewest frames with edges it keeps, however far back they reach: a slow
 *  clock drives two edges a second or fewer, and a one-second window then
 *  holds one or two of them. */
const METER_MIN_SAMPLES = 9;
/** No reading until the edges kept span this long. */
const METER_MIN_SPAN_MS = 250;

/**
 * Cycles per second as the circuit actually ran, for the readout; below the
 * setting once a frame's budget runs out.
 *
 * The rate is the edges driven between the oldest and the newest frame that
 * drove any, over the time between those two frames. Counting the edges that
 * fall inside a fixed window instead misreads a slow clock: at 1 Hz a second
 * holds two edges or, when one sits on its boundary, one, and the meter
 * showed 0.5 Hz for a clock that kept perfect time. A clock that stops
 * keeping up drives no edge when one is due, so the wait since the newest
 * edge, once it is clearly longer than the usual gap, counts against the rate.
 */
export class RateMeter {
  /** Frames that drove edges, oldest first. */
  private readonly samples: { at: number; edges: number }[] = [];

  add(nowMs: number, edges: number): void {
    if (edges > 0) this.samples.push({ at: nowMs, edges });
    while (this.samples.length > METER_MIN_SAMPLES && nowMs - this.samples[0].at > METER_WINDOW_MS) this.samples.shift();
  }

  /** Null until two frames with edges are far enough apart to measure over. */
  hz(nowMs: number): number | null {
    if (this.samples.length < 2) return null;
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const span = last.at - first.at;
    if (span < METER_MIN_SPAN_MS) return null;
    // The first frame's edges fell before the span it opens.
    let edges = 0;
    for (let i = 1; i < this.samples.length; i += 1) edges += this.samples[i].edges;
    const usualGap = span / (this.samples.length - 1);
    const overdue = Math.max(0, nowMs - last.at - 1.5 * usualGap);
    return (edges / 2) * (1000 / (span + overdue));
  }
}
