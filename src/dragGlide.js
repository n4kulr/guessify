/**
 * Inertial glide after a drag (shelves, the scratchable vinyl).
 * Velocity continuity: whatever speed the hand let go at carries on and
 * decays, instead of the motion stopping dead on release.
 */

/** Only the last stretch of the drag decides the throw. */
const SAMPLE_WINDOW_MS = 100;
/** Velocity kept per 16ms frame. Lower stops sooner. */
const FRICTION_PER_FRAME = 0.94;
/** Below this (units per ms) the glide is done. */
const STOP_SPEED = 0.02;

/** Keep only samples inside the window that ends at `now`. */
export function trimSamples(samples, now) {
  return samples.filter((s) => now - s.t <= SAMPLE_WINDOW_MS);
}

/** Release velocity in units/ms from `{ t, pos }` samples (0 if too few). */
export function releaseVelocity(samples, now) {
  const recent = trimSamples(samples, now);
  if (recent.length < 2) return 0;
  const first = recent[0];
  const last = recent[recent.length - 1];
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  // A hand that stopped before letting go shouldn't throw.
  if (now - last.t > 50) return 0;
  return (last.pos - first.pos) / dt;
}

/** Advance a glide by `dtMs`: how far to move, and the decayed velocity. */
export function glideStep(velocity, dtMs) {
  const decayed = velocity * Math.pow(FRICTION_PER_FRAME, dtMs / 16);
  const distance = ((velocity + decayed) / 2) * dtMs;
  return { distance, velocity: decayed, done: Math.abs(decayed) < STOP_SPEED };
}

/**
 * Run a glide on animation frames. `apply(distance)` moves the target and
 * returns false to stop early (e.g. hit the end). Returns a cancel function.
 */
export function startGlide(velocity, apply, onDone) {
  if (Math.abs(velocity) < STOP_SPEED) {
    onDone?.();
    return () => {};
  }
  let v = velocity;
  let last = performance.now();
  let raf = requestAnimationFrame(function frame(now) {
    const step = glideStep(v, Math.min(48, now - last));
    last = now;
    v = step.velocity;
    if (apply(step.distance) === false || step.done) {
      raf = null;
      onDone?.();
      return;
    }
    raf = requestAnimationFrame(frame);
  });
  return () => {
    if (raf != null) cancelAnimationFrame(raf);
    raf = null;
  };
}
