import { useEffect } from "react";
import { isFinePointerPc } from "./useSpaceTogglePlay.js";

/**
 * Focus management without stealing Space: we don't auto-focus the guess box
 * (Space toggles play only while no field is focused). Instead, when nothing
 * editable has focus, the first letter typed moves focus into the title field.
 * Focusing during keydown lets the browser deliver that same keystroke there,
 * so nothing is lost.
 */
export function shouldRouteKeyToGuess(e) {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.key.length !== 1 || e.key === " ") return false;
  const target = e.target;
  if (target?.closest?.("input, textarea, select, [contenteditable=true], dialog, [role=dialog]")) {
    return false;
  }
  return true;
}

/** `titleFieldRef` wraps the title <input>. */
export function useTypeToGuess(titleFieldRef, enabled) {
  useEffect(() => {
    if (!enabled || !isFinePointerPc()) return undefined;
    function onKey(e) {
      if (!shouldRouteKeyToGuess(e)) return;
      const input = titleFieldRef.current?.querySelector("input:not([disabled])");
      if (!input || !input.offsetParent) return; // hidden or collapsed
      input.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [titleFieldRef, enabled]);
}
