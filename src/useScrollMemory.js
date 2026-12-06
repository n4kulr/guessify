import { useEffect, useLayoutEffect } from "react";

const PREFIX = "guessify-scroll:";

function read(key) {
  try {
    const n = Number(sessionStorage.getItem(PREFIX + key));
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function write(key, value) {
  try {
    sessionStorage.setItem(PREFIX + key, String(Math.round(value)));
  } catch {
    /* private mode / blocked storage: just don't remember */
  }
}

/**
 * Scroll position restoration for a shelf: back out of a game and the shelf
 * is where you left it, not rewound to the first CD. Per tab (sessionStorage).
 * `ready` should change when the items render (e.g. their count), since the
 * saved offset can't be applied to an empty strip.
 */
export function useScrollMemory(scrollRef, key, { axis = "x", ready = true } = {}) {
  const vertical = axis === "y";

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !ready) return;
    const saved = read(key);
    if (!saved) return;
    if (vertical) el.scrollTop = saved;
    else el.scrollLeft = saved;
  }, [scrollRef, key, vertical, ready]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = null;
    function onScroll() {
      if (raf != null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        write(key, vertical ? el.scrollTop : el.scrollLeft);
      });
    }
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (raf != null) cancelAnimationFrame(raf);
    };
  }, [scrollRef, key, vertical]);
}
