/**
 * Self-check: drag release velocity and glide decay.
 * Run: node src/dragGlide.check.js
 */
import assert from "node:assert/strict";
import { releaseVelocity, glideStep } from "./dragGlide.js";

const flick = [
  { t: 0, pos: 0 },
  { t: 50, pos: 50 },
  { t: 100, pos: 100 },
];
assert.equal(releaseVelocity(flick, 100), 1, "1px/ms flick");
assert.equal(releaseVelocity(flick, 200), 0, "paused before release: no throw");
assert.equal(releaseVelocity([{ t: 0, pos: 0 }], 0), 0, "one sample: no throw");
assert.ok(releaseVelocity([{ t: 0, pos: 0 }, { t: 400, pos: 10 }, { t: 450, pos: 60 }], 450) === 1, "only the last 100ms counts");

let v = 1;
let travelled = 0;
let frames = 0;
while (frames < 1000) {
  const s = glideStep(v, 16);
  travelled += s.distance;
  v = s.velocity;
  frames++;
  if (s.done) break;
}
assert.ok(frames < 120, "glide settles within ~2s");
assert.ok(travelled > 100 && travelled < 400, `a 1px/ms flick coasts a few hundred px (got ${travelled})`);
assert.ok(glideStep(-1, 16).distance < 0, "glides both ways");

console.log("dragGlide.check: ok");
