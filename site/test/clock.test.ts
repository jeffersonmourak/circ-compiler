// The Clock panel's arithmetic and the session's batched clock drive.
import { describe, expect, test } from 'bun:test';
import {
  ClockPacer, RateMeter, COMPILED_MAX_HZ, MAX_GAP_MS, MAX_HZ, MIN_HZ, SLIDER_STEPS, maxHzFor,
  clampHz, clockable, formatHz, hzToSlider, nextLevel, parseHz, pickClockPin, sliderToHz,
} from '../src/scripts/clock.ts';
import { SimSession, type SessionEvent } from '../src/scripts/sim-session.ts';
import { AND_GATE, MEMORIES, evaluateAnd, evaluateRom, stubRuntime, type StubRuntime } from './sim-stub.ts';

describe('frequencies', () => {
  test('parse reads plain numbers, units and a k', () => {
    expect(parseHz('2')).toBe(2);
    expect(parseHz(' 0.5 Hz ')).toBe(0.5);
    expect(parseHz('.25')).toBe(0.25);
    expect(parseHz('1k')).toBe(1000);
    expect(parseHz('1.5 kHz')).toBe(1500);
    for (const bad of ['', 'fast', '-1', '0', '1e3', '2 3']) expect(parseHz(bad)).toBeNull();
  });

  test('out-of-range values clamp', () => {
    expect(parseHz('0.001')).toBe(MIN_HZ);
    expect(parseHz('999k')).toBe(MAX_HZ);
    expect(clampHz(5)).toBe(5);
  });

  test('format is short and reads back', () => {
    expect(formatHz(0.5)).toBe('0.5');
    expect(formatHz(1)).toBe('1');
    expect(formatHz(12.34)).toBe('12.3');
    expect(formatHz(250)).toBe('250');
    expect(formatHz(2500)).toBe('2.5k');
    for (const hz of [0.1, 0.75, 3, 60, 440, 2500, 10000]) expect(parseHz(formatHz(hz))).toBe(hz);
  });

  test('the slider is logarithmic and spans the range', () => {
    expect(sliderToHz(0)).toBe(MIN_HZ);
    expect(sliderToHz(SLIDER_STEPS)).toBe(MAX_HZ);
    expect(sliderToHz(SLIDER_STEPS / 5)).toBeCloseTo(1, 5);
    for (const hz of [0.1, 1, 10, 100, 1000, 10000]) expect(sliderToHz(hzToSlider(hz))).toBeCloseTo(hz, 5);
    expect(hzToSlider(0.0001)).toBe(0);
  });
});

describe('pins', () => {
  const pins = [
    { name: 'data', kind: 'in' as const, width: 8 },
    { name: 'reset', kind: 'in' as const, width: 1 },
    { name: 'cpu_clock', kind: 'in' as const, width: 1 },
    { name: 'q', kind: 'out' as const, width: 1 },
  ];

  test('only one-bit inputs can carry a clock', () => {
    expect(clockable(pins).map((p) => p.name)).toEqual(['reset', 'cpu_clock']);
  });

  test('a pin named for a clock is offered first', () => {
    expect(pickClockPin(pins)).toBe('cpu_clock');
    expect(pickClockPin([{ name: 'clk', kind: 'in', width: 1 }])).toBe('clk');
    expect(pickClockPin([{ name: 'a', kind: 'in', width: 1 }, { name: 'b', kind: 'in', width: 1 }])).toBe('a');
    // `clicks` is not a clock.
    expect(pickClockPin([{ name: 'clicks', kind: 'in', width: 1 }, { name: 'ck', kind: 'in', width: 1 }])).toBe('ck');
    expect(pickClockPin([{ name: 'bus', kind: 'in', width: 4 }])).toBeNull();
  });

  test('a pin that is not low goes low first', () => {
    expect(nextLevel(0)).toBe(1);
    expect(nextLevel(1)).toBe(0);
    expect(nextLevel(2)).toBe(0);
  });
});

describe('ClockPacer', () => {
  test('owes two edges per cycle and carries the fraction', () => {
    const pacer = new ClockPacer(1);
    expect(pacer.due(0)).toBe(0);
    expect(pacer.due(200)).toBe(0);
    expect(pacer.due(400)).toBe(0);
    expect(pacer.due(600)).toBe(1);
    expect(pacer.due(800)).toBe(0);
    expect(pacer.due(1000)).toBe(1);
  });

  test('a fast clock owes many edges a frame, without drift', () => {
    const pacer = new ClockPacer(1000);
    pacer.due(0);
    let edges = 0;
    for (let t = 16; t <= 1600; t += 16) edges += pacer.due(t);
    expect(edges).toBe(3200);
  });

  test('a hidden tab is not a backlog', () => {
    const pacer = new ClockPacer(10);
    pacer.due(0);
    expect(pacer.due(60_000)).toBe((MAX_GAP_MS * 2 * 10) / 1000);
  });

  test('a new frequency applies from the next frame', () => {
    const pacer = new ClockPacer(1);
    pacer.due(0);
    pacer.setHz(50);
    expect(pacer.frequency).toBe(50);
    expect(pacer.due(100)).toBe(10);
  });
});

describe('RateMeter', () => {
  test('reports cycles per second over the last second', () => {
    const meter = new RateMeter();
    expect(meter.hz(0)).toBeNull();
    for (let t = 0; t <= 2000; t += 100) meter.add(t, 4);
    expect(meter.hz(2000)).toBeCloseTo(20, 5);
  });

  /** A repeatable stream of frame lengths between `lo` and `hi` ms. */
  function frameTimes(seed: number, lo: number, hi: number) {
    let x = seed >>> 0;
    return () => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return lo + (x / 2 ** 32) * (hi - lo);
    };
  }

  /** Run a clock that always keeps up, as the Clock card does, and collect
   *  every reading after `warmupMs` beside the rate the edges really had. */
  function run(hz: number, next: () => number, totalMs: number, warmupMs: number) {
    const pacer = new ClockPacer(hz);
    const meter = new RateMeter();
    const readings: number[] = [];
    let edges = 0;
    let firstEdgeAt: number | null = null;
    let lastEdgeAt = 0;
    for (let now = 0; now < totalMs; now += next()) {
      const due = pacer.due(now);
      if (due > 0) {
        if (firstEdgeAt === null) firstEdgeAt = now; else edges += due;
        lastEdgeAt = now;
      }
      meter.add(now, due);
      const reading = meter.hz(now);
      if (now >= warmupMs && reading !== null) readings.push(reading);
    }
    return { readings, trueHz: (edges / 2) * (1000 / (lastEdgeAt - firstEdgeAt!)) };
  }

  test('even frames: a slow clock that keeps time never reads as behind', () => {
    // The fixed one-second window read 0.50 Hz here on one frame in a hundred.
    for (const frame of [1000 / 120, 1000 / 60, 1000 / 30]) {
      const { readings, trueHz } = run(1, () => frame, 30_000, 3000);
      expect(trueHz).toBeCloseTo(1, 1);
      expect(readings.length).toBeGreaterThan(100);
      expect(Math.min(...readings)).toBeGreaterThan(0.95);
      expect(Math.max(...readings)).toBeLessThan(1.05);
    }
  });

  test('uneven frames: every reading stays close to the true rate', () => {
    for (const hz of [0.5, 1, 2, 3, 7, 20, 250, 1000]) {
      for (const seed of [1, 2, 3]) {
        // Frames from 4 ms to 120 ms: a busy page, never long enough for the
        // pacer to drop time (MAX_GAP_MS).
        const { readings, trueHz } = run(hz, frameTimes(seed, 4, 120), 60_000, 20_000);
        expect(trueHz / hz).toBeGreaterThan(0.97);
        expect(readings.length).toBeGreaterThan(100);
        const worst = Math.max(...readings.map((r) => Math.abs(r - trueHz) / trueHz));
        // The readout calls a clock behind below 0.9 of its setting.
        expect(worst).toBeLessThan(0.1);
      }
    }
  });

  test('no reading until two frames with edges are a quarter second apart', () => {
    const meter = new RateMeter();
    meter.add(0, 0);
    meter.add(10, 2);
    expect(meter.hz(10)).toBeNull();
    meter.add(100, 2);
    expect(meter.hz(100)).toBeNull();
    meter.add(300, 2);
    expect(meter.hz(300)).not.toBeNull();
  });

  test('a clock that stops keeping up reads lower with every frame', () => {
    const meter = new RateMeter();
    for (let t = 0; t <= 4000; t += 500) meter.add(t, 1);
    expect(meter.hz(4000)).toBeCloseTo(1, 5);
    // Frames go on; no edge arrives.
    const later: number[] = [];
    for (let t = 4100; t <= 8000; t += 100) { meter.add(t, 0); later.push(meter.hz(t)!); }
    // An edge late by less than half its gap is jitter, not a stall.
    expect(later[5]).toBeCloseTo(1, 5);
    expect(later.at(-1)!).toBeLessThan(0.65);
    for (let i = 1; i < later.length; i += 1) expect(later[i]).toBeLessThanOrEqual(later[i - 1]);
  });

  test('a fast clock is measured over the last second', () => {
    const meter = new RateMeter();
    for (let t = 0; t <= 3000; t += 10) meter.add(t, 4);
    for (let t = 3010; t <= 5000; t += 10) meter.add(t, 2);
    expect(meter.hz(5000)).toBeCloseTo(100, 5);
  });
});

describe('SimSession.clock', () => {
  async function session() {
    const made: StubRuntime[] = [];
    const s = await SimSession.build({
      bytes: new Uint8Array([0]),
      load: async () => { const rt = stubRuntime(AND_GATE, evaluateAnd); made.push(rt); return rt; },
    });
    const events: SessionEvent[] = [];
    s.subscribe((e) => events.push(e));
    return { s, events };
  }

  test('a run of edges settles each one and is reported once', async () => {
    const { s, events } = await session();
    s.set('b', 1n);
    events.length = 0;
    const r = s.clock('a', [0, 1, 0, 1]);
    expect(r).toEqual({ ok: true, edges: 4 });
    expect(events).toEqual([
      { kind: 'drive', names: ['a'], assigns: [{ name: 'a', value: 1n, defined: 1n }], origin: 'clock', edges: 4 },
    ]);
    const out = s.get('out');
    expect(out.ok && out.value.value).toBe(1n);
  });

  test('the caller can end a run early, after at least one edge', async () => {
    const { s, events } = await session();
    let asked = 0;
    const r = s.clock('a', [0, 1, 0, 1, 0], () => { asked += 1; return asked >= 2; });
    expect(r).toEqual({ ok: true, edges: 2 });
    expect(events.at(-1)).toMatchObject({ origin: 'clock', edges: 2, assigns: [{ value: 1n }] });
  });

  test('refusals drive nothing and report nothing', async () => {
    const { s, events } = await session();
    expect(s.clock('out', [1])).toMatchObject({ ok: false, code: 'E_NOTIN' });
    expect(s.clock('nope', [1])).toMatchObject({ ok: false, code: 'E_NOPIN' });
    expect(s.clock('a', [])).toEqual({ ok: true, edges: 0 });
    expect(events).toEqual([]);
    const wide = await SimSession.build({ bytes: new Uint8Array([0]), load: async () => stubRuntime(MEMORIES, evaluateRom) });
    expect(wide.clock('pc', [1])).toMatchObject({ ok: false, code: 'E_WIDTH' });
  });
});

describe('the range is the engine\'s', () => {
  test('the event engine keeps 10 kHz; the compiled engine goes higher', () => {
    expect(maxHzFor('event')).toBe(MAX_HZ);
    expect(MAX_HZ).toBe(10_000);
    expect(maxHzFor('compiled')).toBe(COMPILED_MAX_HZ);
    expect(COMPILED_MAX_HZ).toBeGreaterThan(MAX_HZ);
  });

  test('every reading of a frequency takes the maximum it is given', () => {
    expect(parseHz('50k')).toBe(MAX_HZ);
    expect(parseHz('50k', COMPILED_MAX_HZ)).toBe(50_000);
    expect(parseHz('999k', COMPILED_MAX_HZ)).toBe(COMPILED_MAX_HZ);
    expect(clampHz(50_000)).toBe(MAX_HZ);
    expect(clampHz(50_000, COMPILED_MAX_HZ)).toBe(50_000);
    expect(sliderToHz(SLIDER_STEPS, COMPILED_MAX_HZ)).toBe(COMPILED_MAX_HZ);
    expect(hzToSlider(COMPILED_MAX_HZ, COMPILED_MAX_HZ)).toBe(SLIDER_STEPS);
    expect(hzToSlider(MAX_HZ)).toBe(SLIDER_STEPS);
    for (const hz of [0.1, 1, 100, 10_000, 50_000]) expect(Math.abs(sliderToHz(hzToSlider(hz, COMPILED_MAX_HZ), COMPILED_MAX_HZ) / hz - 1)).toBeLessThan(0.01);
    const pacer = new ClockPacer(1, COMPILED_MAX_HZ);
    pacer.setHz(50_000);
    expect(pacer.frequency).toBe(50_000);
    const slow = new ClockPacer(1);
    slow.setHz(50_000);
    expect(slow.frequency).toBe(MAX_HZ);
  });
});
