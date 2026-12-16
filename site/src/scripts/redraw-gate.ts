// When the Live canvas redraws. A drive used to redraw it at once, so a script
// or a pasted program that drove the circuit a hundred times between two
// frames drew a hundred pictures of which the reader saw one, and the drawing
// cost more than the drives. The gate draws once per animation frame, and not
// at all while the canvas is covered: the request is kept and honoured when
// the canvas is shown. Nothing here touches the DOM, so `bun test` drives it;
// the island supplies the frame, the visibility and the draw.

export interface RedrawGate {
  /** The picture is behind the circuit: draw on the next frame, if shown. */
  request(): void;
  /** The canvas came on screen: draw if a request was kept while it was off. */
  shown(): void;
  /** Something else just drew the circuit as it stands: nothing is owed. */
  fresh(): void;
}

export function redrawGate(opts: {
  visible: () => boolean;
  draw: () => void;
  frame: (callback: () => void) => unknown;
}): RedrawGate {
  let stale = false;
  let scheduled = false;
  const schedule = () => {
    if (scheduled || !opts.visible()) return;
    scheduled = true;
    opts.frame(() => {
      scheduled = false;
      if (!stale || !opts.visible()) return;
      stale = false;
      opts.draw();
    });
  };
  return {
    request() { stale = true; schedule(); },
    shown() { if (stale) schedule(); },
    fresh() { stale = false; },
  };
}
