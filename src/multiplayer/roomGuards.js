/**
 * Pure checks the party Worker runs before applying a player's action.
 * Kept out of party/room.js so they can be tested without a Durable Object.
 */
import { GUESS_GAP_MS, TIMED_GUESS_GRACE_MS } from "./constants.js";

/**
 * Is a timed round past its buzzer plus coyote grace? The clock players see
 * ends at `roundEndsAt`; the room only closes `TIMED_GUESS_GRACE_MS` later.
 */
export function isTimedRoundOver(roundEndsAt, now = Date.now()) {
  if (!roundEndsAt) return false;
  return now >= roundEndsAt + TIMED_GUESS_GRACE_MS;
}

/** Milliseconds until the timed round actually closes (0 when already over). */
export function msUntilTimedRoundCloses(roundEndsAt, now = Date.now()) {
  return Math.max(0, roundEndsAt + TIMED_GUESS_GRACE_MS - now);
}

/**
 * Input buffering: how long a guess must wait before the rate gap allows it.
 * 0 means apply now. The room holds the newest early guess for this long
 * instead of dropping it, so a quick fix-and-resubmit still lands.
 */
export function guessGapWaitMs(lastGuessAt, now = Date.now()) {
  if (!lastGuessAt) return 0;
  return Math.max(0, lastGuessAt + GUESS_GAP_MS - now);
}

/**
 * Round-scoped actions (guess, skip, hint, next) carry the round they were
 * made in. One that arrives late, e.g. flushed from the client's outbox
 * after a reconnect, must not land on a different round. Old clients that
 * send no `roundIdx` are trusted, as before.
 */
export function isStaleRoundAction(state, msg) {
  if (msg?.roundIdx == null) return false;
  return Number(msg.roundIdx) !== state?.roundIdx;
}

/**
 * A skip says which unlock step the player was on when they pressed it, so
 * the same press delivered twice can't skip twice.
 */
export function isStaleSkip(currentStep, msg) {
  if (msg?.fromStep == null) return false;
  return Number(msg.fromStep) !== currentStep;
}

/** How many recent message ids each player keeps for duplicate detection. */
export const SEEN_ID_LIMIT = 32;

/**
 * Idempotency: remember a client message id. Returns true when the id was
 * already seen (a duplicate to ignore). Messages without an id always apply.
 */
export function markMessageSeen(seenIds, id) {
  if (!id) return false;
  const key = String(id).slice(0, 64);
  if (seenIds.includes(key)) return true;
  seenIds.push(key);
  if (seenIds.length > SEEN_ID_LIMIT) seenIds.splice(0, seenIds.length - SEEN_ID_LIMIT);
  return false;
}
