/**
 * Self-check: coyote time, guess buffering, and stale/duplicate action guards.
 * Run: node src/roomGuards.check.js
 */
import assert from "node:assert/strict";
import { GUESS_GAP_MS, TIMED_GUESS_GRACE_MS } from "./multiplayer/constants.js";
import {
  isTimedRoundOver,
  msUntilTimedRoundCloses,
  guessGapWaitMs,
  isStaleRoundAction,
  isStaleSkip,
  markMessageSeen,
  SEEN_ID_LIMIT,
} from "./multiplayer/roomGuards.js";

const endsAt = 100_000;
assert.equal(isTimedRoundOver(endsAt, endsAt - 1), false, "open before the buzzer");
assert.equal(isTimedRoundOver(endsAt, endsAt + 50), false, "coyote: a guess just after 0:00 still lands");
assert.equal(isTimedRoundOver(endsAt, endsAt + TIMED_GUESS_GRACE_MS), true, "closed after the grace");
assert.equal(isTimedRoundOver(null, endsAt), false, "no deadline, never over");
assert.equal(msUntilTimedRoundCloses(endsAt, endsAt), TIMED_GUESS_GRACE_MS);
assert.equal(msUntilTimedRoundCloses(endsAt, endsAt + 10_000), 0);

assert.equal(guessGapWaitMs(0, 5000), 0, "first guess goes straight through");
assert.equal(guessGapWaitMs(5000, 5000 + 100), GUESS_GAP_MS - 100, "early guess waits out the gap");
assert.equal(guessGapWaitMs(5000, 5000 + GUESS_GAP_MS), 0);

assert.equal(isStaleRoundAction({ roundIdx: 2 }, { roundIdx: 2 }), false);
assert.equal(isStaleRoundAction({ roundIdx: 3 }, { roundIdx: 2 }), true, "late flush from round 2 can't hit round 3");
assert.equal(isStaleRoundAction({ roundIdx: 3 }, {}), false, "old clients without roundIdx still work");

assert.equal(isStaleSkip(1, { fromStep: 1 }), false);
assert.equal(isStaleSkip(2, { fromStep: 1 }), true, "the same skip twice only unlocks once");
assert.equal(isStaleSkip(2, {}), false);

const seen = [];
assert.equal(markMessageSeen(seen, "a"), false);
assert.equal(markMessageSeen(seen, "a"), true, "duplicate id ignored");
assert.equal(markMessageSeen(seen, undefined), false, "no id always applies");
for (let i = 0; i < SEEN_ID_LIMIT * 2; i++) markMessageSeen(seen, `id${i}`);
assert.equal(seen.length, SEEN_ID_LIMIT, "memory stays bounded");

console.log("roomGuards.check: ok");
