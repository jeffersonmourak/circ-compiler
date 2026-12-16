import { describe, expect, test } from 'bun:test';
import { redrawGate } from '../src/scripts/redraw-gate.ts';

/** A gate over a hand-cranked frame clock. */
function rig() {
  const frames: (() => void)[] = [];
  const state = { visible: true, draws: 0 };
  const gate = redrawGate({
    visible: () => state.visible,
    draw: () => { state.draws += 1; },
    frame: (callback) => { frames.push(callback); },
  });
  /** Run the frame callbacks queued so far, as one animation frame does. */
  const frame = () => { for (const callback of frames.splice(0)) callback(); };
  return { gate, state, frame, pending: () => frames.length };
}

describe('redrawGate', () => {
  test('nothing is drawn inside the request', () => {
    const { gate, state } = rig();
    gate.request();
    expect(state.draws).toBe(0);
  });

  test('a hundred requests between two frames draw once', () => {
    const { gate, state, frame, pending } = rig();
    for (let i = 0; i < 100; i += 1) gate.request();
    expect(pending()).toBe(1);
    frame();
    expect(state.draws).toBe(1);
    frame();
    expect(state.draws).toBe(1);
  });

  test('each frame with a request draws again', () => {
    const { gate, state, frame } = rig();
    gate.request(); frame();
    gate.request(); frame();
    expect(state.draws).toBe(2);
  });

  test('a covered canvas is not drawn and asks for no frame', () => {
    const { gate, state, frame, pending } = rig();
    state.visible = false;
    gate.request();
    expect(pending()).toBe(0);
    frame();
    expect(state.draws).toBe(0);
  });

  test('showing the canvas draws what was requested while it was covered, once', () => {
    const { gate, state, frame } = rig();
    state.visible = false;
    gate.request(); gate.request();
    state.visible = true;
    gate.shown();
    frame();
    expect(state.draws).toBe(1);
    gate.shown();
    frame();
    expect(state.draws).toBe(1);
  });

  test('showing a canvas nothing was requested for draws nothing', () => {
    const { gate, state, frame, pending } = rig();
    gate.shown();
    expect(pending()).toBe(0);
    frame();
    expect(state.draws).toBe(0);
  });

  test('a canvas covered before its frame keeps the request for later', () => {
    const { gate, state, frame } = rig();
    gate.request();
    state.visible = false;
    frame();
    expect(state.draws).toBe(0);
    state.visible = true;
    gate.shown();
    frame();
    expect(state.draws).toBe(1);
  });

  test('a fresh canvas owes nothing', () => {
    const { gate, state, frame } = rig();
    state.visible = false;
    gate.request();
    gate.fresh();
    state.visible = true;
    gate.shown();
    frame();
    expect(state.draws).toBe(0);
  });
});
